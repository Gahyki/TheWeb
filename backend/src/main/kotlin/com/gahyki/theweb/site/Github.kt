package com.gahyki.theweb.site

import com.gahyki.theweb.config.Logs
import com.gahyki.theweb.http.BodyKind
import com.gahyki.theweb.http.ErrorFamily
import com.gahyki.theweb.http.Guard
import com.gahyki.theweb.http.Reply
import com.gahyki.theweb.http.RouteSpec
import com.gahyki.theweb.text.JsUri
import com.gahyki.theweb.json.JsonArray
import com.gahyki.theweb.json.JsonBool
import com.gahyki.theweb.json.JsonNumber
import com.gahyki.theweb.json.JsonObject
import com.gahyki.theweb.json.JsonRefused
import com.gahyki.theweb.json.JsonString
import com.gahyki.theweb.json.JsonValue
import com.gahyki.theweb.json.JsonWriter
import com.gahyki.theweb.json.StrictJson
import com.gahyki.theweb.json.obj
import tools.jackson.core.JacksonException
import tools.jackson.core.ObjectReadContext
import tools.jackson.core.StreamReadConstraints
import tools.jackson.core.json.JsonFactory
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.math.BigDecimal
import java.net.URI
import java.net.URISyntaxException
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.ByteBuffer
import java.time.Clock
import java.time.Duration
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionStage
import java.util.concurrent.ExecutionException
import java.util.concurrent.Flow
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

data class UpstreamRequest(val method: String, val url: String, val headers: List<Pair<String, String>>, val body: String? = null)

class UpstreamReply(val status: Int, val body: ByteArray)

/** One HTTP exchange with GitHub. It throws when the exchange fails, runs past its deadline or its cap. */
fun interface GithubUpstream {
    fun send(request: UpstreamRequest): UpstreamReply
}

/**
 * The JDK's client, one deadline per exchange covering the reply's body too, a cap on the body,
 * no redirects and no proxy.
 */
class JdkGithubUpstream(
    private val maxBytes: Int = MAX_BYTES,
    private val deadline: Duration = DEADLINE,
) : GithubUpstream {
    private val client: HttpClient = HttpClient.newBuilder()
        .version(HttpClient.Version.HTTP_1_1)
        .followRedirects(HttpClient.Redirect.NEVER)
        .proxy(HttpClient.Builder.NO_PROXY)
        .connectTimeout(deadline)
        .build()

    override fun send(request: UpstreamRequest): UpstreamReply {
        // The JDK's message for a refused header quotes the value, which can be the token.
        val built = try {
            val builder = HttpRequest.newBuilder(URI(request.url)).timeout(deadline)
            for ((name, value) in request.headers) builder.header(name, value)
            builder.method(request.method, request.body?.let { HttpRequest.BodyPublishers.ofString(it) } ?: HttpRequest.BodyPublishers.noBody())
            builder.build()
        } catch (_: IllegalArgumentException) {
            throw IOException("The GitHub request couldn't be built.")
        } catch (_: URISyntaxException) {
            throw IOException("The GitHub request couldn't be built.")
        }
        val exchange = client.sendAsync(built) { CappedBody(maxBytes) }
        val response = try {
            exchange.get(deadline.toMillis(), TimeUnit.MILLISECONDS)
        } catch (_: TimeoutException) {
            exchange.cancel(true)
            throw IOException("GitHub didn't answer within ${deadline.toSeconds()} s.")
        } catch (error: ExecutionException) {
            throw error.cause ?: error
        }
        return UpstreamReply(response.statusCode(), response.body())
    }

    /** Collects the body, and gives up once it passes `max` bytes. */
    private class CappedBody(private val max: Int) : HttpResponse.BodySubscriber<ByteArray> {
        private val result = CompletableFuture<ByteArray>()
        private val out = ByteArrayOutputStream()
        private lateinit var subscription: Flow.Subscription

        override fun getBody(): CompletionStage<ByteArray> = result

        override fun onSubscribe(subscription: Flow.Subscription) {
            this.subscription = subscription
            subscription.request(1)
        }

        override fun onNext(item: List<ByteBuffer>) {
            for (buffer in item) {
                if (out.size().toLong() + buffer.remaining() > max) {
                    subscription.cancel()
                    result.completeExceptionally(IOException("GitHub's reply is over ${max / 1024} KiB."))
                    return
                }
                val bytes = ByteArray(buffer.remaining())
                buffer.get(bytes)
                out.write(bytes)
            }
            subscription.request(1)
        }

        override fun onError(throwable: Throwable) {
            result.completeExceptionally(throwable)
        }

        override fun onComplete() {
            result.complete(out.toByteArray())
        }
    }

    companion object {
        const val MAX_BYTES = 1024 * 1024
        val DEADLINE: Duration = Duration.ofSeconds(8)
    }
}

data class FeaturedRepo(val name: String, val description: String?, val stars: Long, val language: String?, val url: String)

data class Contributions(val total: Double, val weeks: List<List<Double>>)

data class GithubSnapshot(val repos: List<FeaturedRepo>, val contributions: Contributions?) {
    fun toJson(): Map<String, Any?> = obj(
        "repos" to repos.map { obj("name" to it.name, "description" to it.description, "stars" to it.stars, "language" to it.language, "url" to it.url) },
        "contributions" to contributions?.let { obj("total" to it.total, "weeks" to it.weeks) },
    )
}

class GithubUnavailable(message: String) : RuntimeException(message)

/** GitHub's replies as JSON.parse reads them, within the 1 MiB the upstream allows. */
object UpstreamJson {
    private val factory: JsonFactory = JsonFactory.builder()
        .streamReadConstraints(
            StreamReadConstraints.builder()
                .maxNestingDepth(64)
                .maxDocumentLength(JdkGithubUpstream.MAX_BYTES.toLong())
                .maxNumberLength(64)
                .build(),
        )
        .build()

    fun parse(bytes: ByteArray): JsonValue = try {
        factory.createParser(ObjectReadContext.empty(), bytes).use { parser ->
            val first = parser.nextToken() ?: throw GithubUnavailable("GitHub sent an empty reply.")
            StrictJson.read(parser, first).also { if (parser.nextToken() != null) throw GithubUnavailable("GitHub's reply has trailing data.") }
        }
    } catch (_: JacksonException) {
        throw GithubUnavailable("GitHub's reply is not JSON.")
    } catch (_: JsonRefused) {
        throw GithubUnavailable("GitHub's reply is not JSON.")
    }
}

/** The TypeScript backend's shaping, with stars held to non-negative whole numbers. */
object GithubShapes {
    const val FEATURED = 4

    fun repos(payload: JsonValue): List<FeaturedRepo> {
        if (payload !is JsonArray) throw GithubUnavailable("GitHub repos payload is not an array.")
        return payload.items.filterIsInstance<JsonObject>()
            .filter { it["fork"] != JsonBool(true) }
            .map { entry ->
                FeaturedRepo(
                    name = (entry["name"] as? JsonString)?.value ?: "",
                    description = (entry["description"] as? JsonString)?.value,
                    stars = stars(entry["stargazers_count"]),
                    language = (entry["language"] as? JsonString)?.value,
                    url = (entry["html_url"] as? JsonString)?.value ?: "",
                )
            }
            // Only https://github.com/ links may reach an href in the frontend.
            .filter { it.name.isNotEmpty() && it.url.startsWith("https://github.com/") }
            .sortedByDescending { it.stars }
            .take(FEATURED)
    }

    /** A whole number from 0 to 2^53 - 1; anything else counts as 0. */
    fun stars(value: JsonValue?): Long {
        val text = (value as? JsonNumber)?.text ?: return 0
        val number = try {
            BigDecimal(text)
        } catch (_: NumberFormatException) {
            return 0
        }
        if (number.signum() < 0 || number.stripTrailingZeros().scale() > 0 || number > MAX_SAFE) return 0
        return number.toLong()
    }

    private val MAX_SAFE = BigDecimal(9_007_199_254_740_991L)

    /** Strict down to the calendar; a malformed week becomes [] and a malformed day 0. */
    fun contributions(payload: JsonValue): Contributions {
        val calendar = path(payload, "data", "user", "contributionsCollection", "contributionCalendar")
            ?: throw GithubUnavailable("GitHub contributions payload has an unexpected shape.")
        val total = finite(calendar["totalContributions"]) ?: throw GithubUnavailable("GitHub contributions payload has an unexpected shape.")
        val weeks = calendar["weeks"] as? JsonArray ?: throw GithubUnavailable("GitHub contributions payload has an unexpected shape.")
        return Contributions(
            total,
            weeks.items.map { week ->
                val days = ((week as? JsonObject)?.get("contributionDays") as? JsonArray)?.items ?: emptyList()
                days.map { day -> finite((day as? JsonObject)?.get("contributionCount"))?.takeIf { it >= 0 } ?: 0.0 }
            },
        )
    }

    private fun path(value: JsonValue, vararg keys: String): JsonObject? {
        var current: JsonValue? = value
        for (key in keys) current = (current as? JsonObject)?.get(key)
        return current as? JsonObject
    }

    private fun finite(value: JsonValue?): Double? = (value as? JsonNumber)?.text?.toDoubleOrNull()?.takeIf { it.isFinite() }
}

/**
 * The GitHub snapshot with an in-memory cache per instance: fresh for an hour, one refresh in
 * flight at a time, 60 s without upstream calls after a failure, and the stale copy served
 * whenever a refresh fails.
 */
class GithubSnapshots(
    private val username: String,
    private val token: String?,
    private val upstream: GithubUpstream,
    private val clock: Clock,
    private val ttl: Duration = Duration.ofHours(1),
    private val apiBase: String = "https://api.github.com",
) {
    private class Cached(val expiresAt: Long, val snapshot: GithubSnapshot)

    private val lock = ReentrantLock()

    @Volatile
    private var cache: Cached? = null
    private var inflight: CompletableFuture<GithubSnapshot>? = null
    private var failedUntil = Long.MIN_VALUE

    fun snapshot(): GithubSnapshot {
        cache?.takeIf { it.expiresAt > clock.millis() }?.let { return it.snapshot }
        var mine = false
        val refresh = lock.withLock {
            inflight ?: run {
                // While GitHub is failing, no visitor's request goes upstream.
                if (failedUntil > clock.millis()) return cache?.snapshot ?: throw GithubUnavailable("GitHub upstream recently failed; backing off.")
                mine = true
                CompletableFuture<GithubSnapshot>().also { inflight = it }
            }
        }
        if (mine) {
            // An Error too: the refresh in flight is always cleared and completed.
            val outcome = runCatching { refresh() }
            lock.withLock {
                outcome.onSuccess { cache = Cached(clock.millis() + ttl.toMillis(), it) }
                    .onFailure { failedUntil = clock.millis() + BACKOFF.toMillis() }
                inflight = null
            }
            outcome.fold(refresh::complete, refresh::completeExceptionally)
        }
        return try {
            refresh.get(WAIT.toMillis(), TimeUnit.MILLISECONDS)
        } catch (error: Exception) {
            cache?.snapshot ?: throw ((error as? ExecutionException)?.cause ?: error)
        }
    }

    private fun refresh(): GithubSnapshot {
        val repos = fetchRepos()
        val contributions = try {
            fetchContributions()
        } catch (error: Exception) {
            // The repos still ship without the calendar.
            Logs.failure("GitHub contributions fetch failed.", error)
            null
        }
        return GithubSnapshot(repos, contributions)
    }

    private fun authorization(): List<Pair<String, String>> = if (token == null) emptyList() else listOf("Authorization" to "Bearer $token")

    private fun fetchRepos(): List<FeaturedRepo> {
        val reply = upstream.send(
            UpstreamRequest(
                "GET",
                "$apiBase/users/${JsUri.encodeComponent(username)}/repos?per_page=100&sort=pushed",
                listOf("Accept" to "application/vnd.github+json", "User-Agent" to USER_AGENT) + authorization(),
            ),
        )
        if (reply.status !in 200..299) throw GithubUnavailable("GitHub repos request failed with status ${reply.status}.")
        return GithubShapes.repos(UpstreamJson.parse(reply.body))
    }

    private fun fetchContributions(): Contributions? {
        if (token == null) return null
        val body = JsonWriter.write(obj("query" to CONTRIBUTIONS_QUERY, "variables" to obj("login" to username)))
        val reply = upstream.send(
            UpstreamRequest(
                "POST",
                "$apiBase/graphql",
                listOf("Content-Type" to "application/json", "User-Agent" to USER_AGENT) + authorization(),
                body,
            ),
        )
        if (reply.status !in 200..299) throw GithubUnavailable("GitHub GraphQL request failed with status ${reply.status}.")
        return GithubShapes.contributions(UpstreamJson.parse(reply.body))
    }

    companion object {
        const val USER_AGENT = "gahyki.com"
        val BACKOFF: Duration = Duration.ofSeconds(60)

        /** Two exchanges of 8 s each, and a little to spare. */
        private val WAIT: Duration = Duration.ofSeconds(20)

        /** The TypeScript backend's query, character for character. */
        val CONTRIBUTIONS_QUERY = """
            |
            |  query(${'$'}login: String!) {
            |    user(login: ${'$'}login) {
            |      contributionsCollection {
            |        contributionCalendar {
            |          totalContributions
            |          weeks {
            |            contributionDays {
            |              contributionCount
            |            }
            |          }
            |        }
            |      }
            |    }
            |  }
            |
        """.trimMargin()

        const val SUCCESS_CACHE = "public, max-age=300, s-maxage=1800, stale-while-revalidate=86400"

        /** GET /api/github: the snapshot, cacheable by the CDN; 502 with nothing to serve. */
        fun route(snapshots: GithubSnapshots): RouteSpec = RouteSpec(
            method = "GET",
            path = "/api/github",
            family = ErrorFamily.API,
            body = BodyKind.None,
            needsSignIn = false,
            guard = Guard.NONE,
        ) {
            try {
                Reply.json(200, snapshots.snapshot().toJson()).withHeader("Cache-Control", SUCCESS_CACHE)
            } catch (error: Exception) {
                Logs.failure("GitHub snapshot failed.", error)
                Reply.apiError(502, "GitHub data is unavailable right now.")
            }
        }
    }
}
