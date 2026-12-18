package com.gahyki.theweb.site

import com.gahyki.theweb.json.JsonObject
import com.gahyki.theweb.json.JsonWriter
import com.gahyki.theweb.json.StrictJson
import com.gahyki.theweb.json.obj
import com.gahyki.theweb.support.LogCapture
import com.gahyki.theweb.support.MutableClock
import com.gahyki.theweb.support.TestApp
import com.sun.net.httpserver.HttpServer
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Test
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Primary
import java.net.InetAddress
import java.net.InetSocketAddress
import java.nio.file.Files
import java.nio.file.Path
import java.time.Duration
import java.util.concurrent.CopyOnWriteArrayList

val REPOS_PAYLOAD = listOf(
    obj("name" to "alpha", "description" to "First", "stargazers_count" to 2, "language" to "TypeScript", "html_url" to "https://github.com/Gahyki/alpha", "fork" to false),
    obj("name" to "forked", "description" to "Fork", "stargazers_count" to 99, "language" to "C", "html_url" to "https://github.com/Gahyki/forked", "fork" to true),
    obj("name" to "beta", "description" to null, "stargazers_count" to 7, "language" to "Python", "html_url" to "https://github.com/Gahyki/beta", "fork" to false),
    obj("name" to "gamma", "description" to "Third", "stargazers_count" to 4, "language" to null, "html_url" to "https://github.com/Gahyki/gamma", "fork" to false),
    obj("name" to "delta", "description" to "Fourth", "stargazers_count" to 1, "language" to "Go", "html_url" to "https://github.com/Gahyki/delta", "fork" to false),
    obj("name" to "epsilon", "description" to "Fifth", "stargazers_count" to 0, "language" to "Rust", "html_url" to "https://github.com/Gahyki/epsilon", "fork" to false),
)

fun calendar(total: Any?, weeks: Any?): Map<String, Any?> = obj(
    "data" to obj("user" to obj("contributionsCollection" to obj("contributionCalendar" to obj("totalContributions" to total, "weeks" to weeks)))),
)

val GRAPHQL_PAYLOAD = calendar(
    321,
    listOf(
        obj("contributionDays" to listOf(obj("contributionCount" to 0), obj("contributionCount" to 3))),
        obj("contributionDays" to listOf(obj("contributionCount" to 5))),
    ),
)

/** GitHub as a script: each exchange is recorded, and answered by `reply`. */
class FakeUpstream(@Volatile var reply: (UpstreamRequest) -> UpstreamReply = ok()) : GithubUpstream {
    val requests = CopyOnWriteArrayList<UpstreamRequest>()

    override fun send(request: UpstreamRequest): UpstreamReply {
        requests.add(request)
        return reply(request)
    }

    companion object {
        fun ok(repos: Any? = REPOS_PAYLOAD, graphql: Any? = GRAPHQL_PAYLOAD): (UpstreamRequest) -> UpstreamReply = { request ->
            UpstreamReply(200, JsonWriter.bytes(if (request.url.endsWith("/graphql")) graphql else repos))
        }

        val failingRepos: (UpstreamRequest) -> UpstreamReply = { UpstreamReply(403, "rate limited".toByteArray()) }

        /** The one the app-host fixture and these tests share. */
        val shared = FakeUpstream()
    }
}

@TestConfiguration(proxyBeanMethods = false)
class WithFakeGithub {
    @Bean
    @Primary
    fun fakeGithubUpstream(): GithubUpstream = FakeUpstream.shared
}

/** The TypeScript backend's GitHub tests, plus H24. */
class GithubTest {
    private val clock = MutableClock()

    private fun service(upstream: GithubUpstream, token: String? = null, ttl: Duration = Duration.ofHours(1)) =
        GithubSnapshots("Gahyki", token, upstream, clock, ttl)

    private fun names(snapshot: GithubSnapshot) = snapshot.repos.map { it.name }

    @Test
    fun `answers shaped repos without contributions when no token is set, and serves repeats from its cache`() {
        FakeUpstream.shared.requests.clear()
        FakeUpstream.shared.reply = FakeUpstream.ok()
        TestApp.start(emptyMap(), WithFakeGithub::class.java).use { app ->
            val answer = app.client().get("/api/github")
            assertThat(answer.status).isEqualTo(200)
            assertThat(answer.header("cache-control")).isEqualTo("public, max-age=300, s-maxage=1800, stale-while-revalidate=86400")
            assertThat(answer.header("content-type")).isEqualTo("application/json;charset=utf-8")
            // Forks excluded, sorted by stars, capped at four.
            assertThat(answer.text).isEqualTo(
                """{"repos":[""" +
                    """{"name":"beta","description":null,"stars":7,"language":"Python","url":"https://github.com/Gahyki/beta"},""" +
                    """{"name":"gamma","description":"Third","stars":4,"language":null,"url":"https://github.com/Gahyki/gamma"},""" +
                    """{"name":"alpha","description":"First","stars":2,"language":"TypeScript","url":"https://github.com/Gahyki/alpha"},""" +
                    """{"name":"delta","description":"Fourth","stars":1,"language":"Go","url":"https://github.com/Gahyki/delta"}""" +
                    """],"contributions":null}""",
            )
            val calls = FakeUpstream.shared.requests.size
            assertThat(calls).isEqualTo(1)
            assertThat(app.client().get("/api/github").status).isEqualTo(200)
            assertThat(FakeUpstream.shared.requests).hasSize(calls)
            val repos = FakeUpstream.shared.requests.single()
            assertThat(repos.method).isEqualTo("GET")
            assertThat(repos.url).isEqualTo("https://api.github.com/users/Gahyki/repos?per_page=100&sort=pushed")
            assertThat(repos.headers).containsExactly("Accept" to "application/vnd.github+json", "User-Agent" to "gahyki.com")
            assertThat(repos.body).isNull()
        }
    }

    @Test
    fun `answers exactly the example bodies in contract's github json, which the page's types are checked against`() {
        val examples = StrictJson.parse(Files.readString(Path.of(System.getProperty("theweb.repoRoot"), "contract", "github.json"))) as JsonObject
        assertThat(examples.fields.keys).containsExactly("withToken", "withoutToken")
        for ((name, env) in listOf("withToken" to mapOf("GITHUB_TOKEN" to "test-token"), "withoutToken" to emptyMap())) {
            FakeUpstream.shared.reply = FakeUpstream.ok()
            TestApp.start(env, WithFakeGithub::class.java).use { app ->
                assertThat(app.client().get("/api/github").text).`as`(name).isEqualTo(JsonWriter.write(examples[name]))
            }
        }
    }

    @Test
    fun `fetches the contribution calendar when a token is set, with the exact requests`() {
        val upstream = FakeUpstream()
        val snapshot = service(upstream, token = "test-token").snapshot()
        assertThat(snapshot.contributions!!.total).isEqualTo(321.0)
        assertThat(JsonWriter.write(snapshot.toJson()["contributions"])).isEqualTo("""{"total":321,"weeks":[[0,3],[5]]}""")
        val (repos, graphql) = upstream.requests
        assertThat(repos.headers).containsExactly(
            "Accept" to "application/vnd.github+json", "User-Agent" to "gahyki.com", "Authorization" to "Bearer test-token",
        )
        assertThat(graphql.method).isEqualTo("POST")
        assertThat(graphql.url).isEqualTo("https://api.github.com/graphql")
        assertThat(graphql.headers).containsExactly(
            "Content-Type" to "application/json", "User-Agent" to "gahyki.com", "Authorization" to "Bearer test-token",
        )
        val query = "\n  query(\$login: String!) {\n    user(login: \$login) {\n      contributionsCollection {\n        contributionCalendar {\n" +
            "          totalContributions\n          weeks {\n            contributionDays {\n              contributionCount\n" +
            "            }\n          }\n        }\n      }\n    }\n  }\n"
        assertThat(graphql.body).isEqualTo(JsonWriter.write(obj("query" to query, "variables" to obj("login" to "Gahyki"))))
    }

    @Test
    fun `degrades malformed weeks and days instead of discarding the calendar`() {
        val payload = calendar(42, listOf(obj("contributionDays" to listOf(obj("contributionCount" to "x"), null)), "junk"))
        val snapshot = service(FakeUpstream(FakeUpstream.ok(graphql = payload)), token = "test-token").snapshot()
        assertThat(JsonWriter.write(snapshot.toJson()["contributions"])).isEqualTo("""{"total":42,"weeks":[[0,0],[]]}""")
        val negative = calendar(1, listOf(obj("contributionDays" to listOf(obj("contributionCount" to -2), obj("contributionCount" to 1.5)))))
        val kept = service(FakeUpstream(FakeUpstream.ok(graphql = negative)), token = "test-token").snapshot()
        assertThat(JsonWriter.write(kept.toJson()["contributions"])).isEqualTo("""{"total":1,"weeks":[[0,1.5]]}""")
    }

    @Test
    fun `treats a structurally broken contributions payload as partial success`() {
        for (payload in listOf(
            obj("data" to obj("user" to obj("contributionsCollection" to obj("contributionCalendar" to obj("weeks" to emptyList<Any>()))))),
            obj("data" to obj("user" to null)),
            calendar("321", emptyList<Any>()),
            calendar(1, "weeks"),
        )) {
            LogCapture().use { logs ->
                val snapshot = service(FakeUpstream(FakeUpstream.ok(graphql = payload)), token = "test-token").snapshot()
                assertThat(snapshot.contributions).`as`("$payload").isNull()
                assertThat(snapshot.repos).hasSize(4)
                assertThat(logs.contains("GitHub contributions fetch failed.")).isTrue()
            }
        }
        val failing = FakeUpstream { request -> if (request.url.endsWith("/graphql")) UpstreamReply(502, ByteArray(0)) else FakeUpstream.ok()(request) }
        assertThat(service(failing, token = "t").snapshot().contributions).isNull()
    }

    @Test
    fun `reports upstream failure when nothing is cached`() {
        FakeUpstream.shared.requests.clear()
        FakeUpstream.shared.reply = FakeUpstream.failingRepos
        // Spring sets up logging again as an app starts, so the capture starts after it.
        TestApp.start(emptyMap(), WithFakeGithub::class.java).use { app ->
            LogCapture().use { logs ->
                val answer = app.client().get("/api/github")
                assertThat(answer.status).isEqualTo(502)
                assertThat(answer.text).isEqualTo("""{"error":"GitHub data is unavailable right now."}""")
                assertThat(answer.header("cache-control")).isEqualTo("no-store")
                assertThat(logs.lines).anyMatch { it.startsWith("GitHub snapshot failed. GitHub repos request failed with status 403.") }
            }
        }
        FakeUpstream.shared.reply = FakeUpstream.ok()
    }

    @Test
    fun `backs off after a failed refresh instead of calling upstream again`() {
        val upstream = FakeUpstream(FakeUpstream.failingRepos)
        val snapshots = service(upstream, ttl = Duration.ofSeconds(1))
        assertThatThrownBy { snapshots.snapshot() }.hasMessageContaining("status 403")
        val calls = upstream.requests.size
        clock.advance(Duration.ofMillis(500))
        assertThatThrownBy { snapshots.snapshot() }.hasMessageContaining("backing off")
        assertThat(upstream.requests).hasSize(calls)
        clock.advance(Duration.ofSeconds(60))
        upstream.reply = FakeUpstream.ok()
        assertThat(names(snapshots.snapshot())).containsExactly("beta", "gamma", "alpha", "delta")
    }

    @Test
    fun `serves stale data when a refresh fails`() {
        val upstream = FakeUpstream()
        val snapshots = service(upstream, ttl = Duration.ofSeconds(1))
        val fresh = snapshots.snapshot()
        assertThat(fresh.repos).hasSize(4)
        clock.advance(Duration.ofSeconds(2))
        upstream.reply = FakeUpstream.failingRepos
        assertThat(snapshots.snapshot()).isEqualTo(fresh)
        // And during the backoff that follows.
        assertThat(snapshots.snapshot()).isEqualTo(fresh)
    }

    @Test
    fun `shares one refresh among requests that arrive while it runs`() {
        val started = java.util.concurrent.CountDownLatch(1)
        val release = java.util.concurrent.CountDownLatch(1)
        val upstream = FakeUpstream { request ->
            started.countDown()
            release.await()
            FakeUpstream.ok()(request)
        }
        val snapshots = service(upstream)
        val first = Thread.ofVirtual().start { snapshots.snapshot() }
        started.await()
        val waiters = (1..5).map { Thread.ofVirtual().start { snapshots.snapshot() } }
        Thread.sleep(200)
        release.countDown()
        (waiters + first).forEach { it.join() }
        assertThat(upstream.requests).hasSize(1)
    }

    @Test
    fun `H24 star counts must be non-negative whole numbers, else 0`() {
        val repos = listOf(-5, 1.5, "7", null, 1e3, 3.0, 9_007_199_254_740_993.0).mapIndexed { index, stars ->
            obj("name" to "r$index", "stargazers_count" to stars, "html_url" to "https://github.com/Gahyki/r$index")
        }
        val shaped = GithubShapes.repos(StrictJson.parse(JsonWriter.write(repos)))
        assertThat(shaped.map { it.name to it.stars }).containsExactly("r4" to 1000L, "r5" to 3L, "r0" to 0L, "r1" to 0L)
        assertThat(GithubShapes.stars(com.gahyki.theweb.json.JsonNumber("1.5"))).isZero()
        assertThat(GithubShapes.stars(com.gahyki.theweb.json.JsonNumber("-5"))).isZero()
        assertThat(GithubShapes.stars(com.gahyki.theweb.json.JsonNumber("12"))).isEqualTo(12)
    }

    @Test
    fun `keeps only github links and named repos, and refuses a payload that isn't a list`() {
        val repos = listOf(
            obj("name" to "", "html_url" to "https://github.com/Gahyki/x"),
            obj("name" to "evil", "html_url" to "javascript:alert(1)"),
            obj("name" to "near", "html_url" to "https://github.com.evil.example/x"),
            obj("name" to "ok", "html_url" to "https://github.com/Gahyki/ok"),
            "not an object",
        )
        assertThat(GithubShapes.repos(StrictJson.parse(JsonWriter.write(repos))).map { it.name }).containsExactly("ok")
        assertThatThrownBy { GithubShapes.repos(StrictJson.parse("""{"message":"Not Found"}""")) }.hasMessageContaining("not an array")
    }

    @Test
    fun `H24 the real upstream caps the body at 1 MiB and puts one deadline on the whole exchange`() {
        val server = HttpServer.create(InetSocketAddress(InetAddress.getByName("127.0.0.1"), 0), 0)
        server.createContext("/big") { exchange ->
            val body = ByteArray(2 * 1024 * 1024) { ' '.code.toByte() }.also { it[0] = '['.code.toByte(); it[it.size - 1] = ']'.code.toByte() }
            exchange.sendResponseHeaders(200, body.size.toLong())
            exchange.responseBody.use { it.write(body) }
        }
        server.createContext("/fits") { exchange ->
            val body = JsonWriter.bytes(REPOS_PAYLOAD)
            exchange.sendResponseHeaders(200, body.size.toLong())
            exchange.responseBody.use { it.write(body) }
        }
        server.createContext("/slow") { exchange ->
            // The headers come at once; the body trickles in and never ends within the deadline.
            exchange.sendResponseHeaders(200, 0)
            try {
                exchange.responseBody.use { out ->
                    repeat(40) {
                        out.write(' '.code)
                        out.flush()
                        Thread.sleep(100)
                    }
                }
            } catch (_: Exception) {
            }
        }
        server.executor = java.util.concurrent.Executors.newVirtualThreadPerTaskExecutor()
        server.start()
        try {
            val base = "http://127.0.0.1:${server.address.port}"
            val upstream = JdkGithubUpstream(deadline = Duration.ofSeconds(1))
            assertThat(upstream.send(UpstreamRequest("GET", "$base/fits", emptyList())).status).isEqualTo(200)
            assertThatThrownBy { upstream.send(UpstreamRequest("GET", "$base/big", emptyList())) }.hasMessageContaining("over 1024 KiB")
            val start = System.nanoTime()
            assertThatThrownBy { upstream.send(UpstreamRequest("GET", "$base/slow", emptyList())) }.hasMessageContaining("within 1 s")
            assertThat(Duration.ofNanos(System.nanoTime() - start)).isLessThan(Duration.ofMillis(3000))

            // Through the route: a 2 MiB reply is a 502.
            val snapshots = GithubSnapshots("Gahyki", null, JdkGithubUpstream(), clock, apiBase = "$base/big")
            LogCapture().use { logs ->
                val answer = GithubSnapshots.route(snapshots).handler(dummyCall())
                assertThat(answer.status).isEqualTo(502)
                assertThat(logs.contains("over 1024 KiB")).isTrue()
            }
        } finally {
            server.stop(0)
        }
    }

    /** A 127.0.0.1 GitHub: each context answers with a status and body, and records the Authorization it got. */
    private class LocalGithub : AutoCloseable {
        val server: HttpServer = HttpServer.create(InetSocketAddress(InetAddress.getByName("127.0.0.1"), 0), 0)
        val authorizations = CopyOnWriteArrayList<String?>()
        val base get() = "http://127.0.0.1:${server.address.port}"

        fun answer(path: String, status: Int, body: ByteArray, vararg headers: Pair<String, String>) {
            server.createContext(path) { exchange ->
                authorizations.add(exchange.requestHeaders.getFirst("Authorization"))
                for ((name, value) in headers) exchange.responseHeaders.add(name, value)
                exchange.sendResponseHeaders(status, if (body.isEmpty()) -1 else body.size.toLong())
                exchange.responseBody.use { it.write(body) }
            }
        }

        init {
            server.executor = java.util.concurrent.Executors.newVirtualThreadPerTaskExecutor()
            server.start()
        }

        override fun close() = server.stop(0)
    }

    @Test
    fun `a GITHUB_TOKEN ending in a newline is sent trimmed, as fetch sent it, and never reaches the logs`() {
        LocalGithub().use { github ->
            github.answer("/users/", 200, JsonWriter.bytes(REPOS_PAYLOAD))
            github.answer("/graphql", 200, JsonWriter.bytes(GRAPHQL_PAYLOAD))
            for (raw in listOf("ghp_SECRETVALUE\n", "ghp_SECRETVALUE\r\n")) {
                github.authorizations.clear()
                val token = com.gahyki.theweb.config.Settings.load(mapOf("GITHUB_TOKEN" to raw)).githubToken
                val snapshots = GithubSnapshots("Gahyki", token, JdkGithubUpstream(), clock, apiBase = github.base)
                LogCapture().use { logs ->
                    val answer = GithubSnapshots.route(snapshots).handler(dummyCall())
                    assertThat(answer.status).isEqualTo(200)
                    assertThat(logs.lines).noneMatch { "SECRETVALUE" in it }
                }
                assertThat(github.authorizations).containsExactly("Bearer ghp_SECRETVALUE", "Bearer ghp_SECRETVALUE")
            }
        }
    }

    @Test
    fun `a header value the JDK refuses fails with a fixed message, so a token never reaches the logs`() {
        LocalGithub().use { github ->
            github.answer("/", 200, JsonWriter.bytes(REPOS_PAYLOAD))
            assertThatThrownBy { JdkGithubUpstream().send(UpstreamRequest("GET", github.base, listOf("Authorization" to "Bearer ghp_SECRETVALUE\n"))) }
                .hasMessage("The GitHub request couldn't be built.")
            val snapshots = GithubSnapshots("Gahyki", "ghp_SECRETVALUE\n", JdkGithubUpstream(), clock, apiBase = github.base)
            LogCapture().use { logs ->
                assertThat(GithubSnapshots.route(snapshots).handler(dummyCall()).status).isEqualTo(502)
                assertThat(logs.lines).anyMatch { it.startsWith("GitHub snapshot failed. The GitHub request couldn't be built.") }
                assertThat(logs.lines).noneMatch { "SECRETVALUE" in it }
            }
            assertThat(github.authorizations).isEmpty()
        }
    }

    @Test
    fun `the real upstream follows no redirect and uses no proxy, even when the JVM has a default one`() {
        LocalGithub().use { github ->
            github.answer("/fits", 200, JsonWriter.bytes(REPOS_PAYLOAD))
            github.answer("/moved", 301, ByteArray(0), "Location" to "/fits")
            val proxy = java.net.ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
            val proxied = java.util.concurrent.atomic.AtomicInteger()
            Thread.ofVirtual().start {
                while (!proxy.isClosed) {
                    try {
                        proxy.accept().use { proxied.incrementAndGet() }
                    } catch (_: java.io.IOException) {
                    }
                }
            }
            val previous = java.net.ProxySelector.getDefault()
            java.net.ProxySelector.setDefault(java.net.ProxySelector.of(InetSocketAddress(InetAddress.getByName("127.0.0.1"), proxy.localPort)))
            val upstream = try {
                JdkGithubUpstream()
            } finally {
                java.net.ProxySelector.setDefault(previous)
            }
            try {
                assertThat(upstream.send(UpstreamRequest("GET", "${github.base}/fits", emptyList())).status).isEqualTo(200)
                assertThat(upstream.send(UpstreamRequest("GET", "${github.base}/moved", emptyList())).status).isEqualTo(301)
                assertThat(proxied.get()).isZero()
            } finally {
                proxy.close()
            }
            // Through the route, a redirect is a failed request: 502, as nothing is cached.
            val snapshots = GithubSnapshots("Gahyki", null, JdkGithubUpstream(), clock, apiBase = "${github.base}/moved")
            LogCapture().use { logs ->
                assertThat(GithubSnapshots.route(snapshots).handler(dummyCall()).status).isEqualTo(502)
                assertThat(logs.lines).anyMatch { it.startsWith("GitHub snapshot failed. GitHub repos request failed with status 301.") }
            }
        }
    }

    @Test
    fun `a reply that isn't UTF-8 is not JSON, where JSON-parse took it with U+FFFD`() {
        LocalGithub().use { github ->
            github.answer("/bad", 200, byteArrayOf('['.code.toByte(), '"'.code.toByte(), 0xff.toByte(), '"'.code.toByte(), ']'.code.toByte()))
            val snapshots = GithubSnapshots("Gahyki", null, JdkGithubUpstream(), clock, apiBase = "${github.base}/bad")
            LogCapture().use { logs ->
                assertThat(GithubSnapshots.route(snapshots).handler(dummyCall()).status).isEqualTo(502)
                assertThat(logs.lines).anyMatch { it.startsWith("GitHub snapshot failed. GitHub's reply is not JSON.") }
            }
        }
    }

    @Test
    fun `an Error during a refresh still clears it, so the next call backs off at once and a later one calls GitHub again`() {
        val calls = java.util.concurrent.atomic.AtomicInteger()
        val upstream = FakeUpstream { request -> if (calls.getAndIncrement() == 0) throw AssertionError("refresh broke") else FakeUpstream.ok()(request) }
        val snapshots = service(upstream)
        assertThatThrownBy { snapshots.snapshot() }.isInstanceOf(AssertionError::class.java)
        val start = System.nanoTime()
        assertThatThrownBy { snapshots.snapshot() }.hasMessageContaining("backing off")
        assertThat(Duration.ofNanos(System.nanoTime() - start)).isLessThan(Duration.ofSeconds(1))
        clock.advance(Duration.ofSeconds(61))
        assertThat(names(snapshots.snapshot())).containsExactly("beta", "gamma", "alpha", "delta")
    }

    /** The GitHub route reads nothing from its call. */
    private fun dummyCall() = com.gahyki.theweb.http.Call(
        org.springframework.mock.web.MockHttpServletRequest("GET", "/api/github"), "GET", "/api/github", null, null, null, null, clock.instant(), null,
    )
}
