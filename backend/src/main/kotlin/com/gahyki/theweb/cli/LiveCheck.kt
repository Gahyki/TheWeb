package com.gahyki.theweb.cli

import com.gahyki.theweb.crypto.Totp
import com.gahyki.theweb.json.JsonArray
import com.gahyki.theweb.json.JsonBool
import com.gahyki.theweb.json.JsonObject
import com.gahyki.theweb.json.JsonString
import com.gahyki.theweb.json.JsonWriter
import com.gahyki.theweb.json.StrictJson
import com.gahyki.theweb.limits.Budget
import java.io.IOException
import java.net.ConnectException
import java.net.URI
import java.net.URISyntaxException
import java.net.UnknownHostException
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.net.http.HttpTimeoutException
import java.nio.channels.UnresolvedAddressException
import java.time.Duration
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.time.format.DateTimeParseException
import java.util.Locale
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/** A request the live check sends, and the answer it reads. */
data class Outgoing(val method: String, val uri: URI, val headers: Map<String, String>, val body: String?)

class Incoming(val status: Int, headers: Map<String, List<String>>, val body: String) {
    val headers: Map<String, List<String>> = headers.mapKeys { it.key.lowercase(Locale.ROOT) }

    fun header(name: String): String? = headers[name.lowercase(Locale.ROOT)]?.firstOrNull()

    fun all(name: String): List<String> = headers[name.lowercase(Locale.ROOT)].orEmpty()
}

/** Sends one request; IOException or TimeoutException when no answer came back within `wait`. */
fun interface Sender {
    fun send(request: Outgoing, wait: Duration): Incoming
}

/** The JDK's client: no redirects followed, the JDK's trust store, one deadline for the whole answer. */
class JdkSender : Sender {
    private val client by lazy {
        HttpClient.newBuilder()
            .followRedirects(HttpClient.Redirect.NEVER)
            .version(HttpClient.Version.HTTP_1_1)
            .connectTimeout(Duration.ofSeconds(30))
            .build()
    }

    override fun send(request: Outgoing, wait: Duration): Incoming {
        val body = request.body?.let { HttpRequest.BodyPublishers.ofString(it) } ?: HttpRequest.BodyPublishers.noBody()
        val builder = HttpRequest.newBuilder(request.uri).timeout(wait).method(request.method, body)
        for ((name, value) in request.headers) builder.header(name, value)
        val answer = client.sendAsync(builder.build(), HttpResponse.BodyHandlers.limiting(HttpResponse.BodyHandlers.ofString(), MAX_BODY))
        val response = try {
            answer.get(wait.toMillis(), TimeUnit.MILLISECONDS)
        } catch (error: TimeoutException) {
            answer.cancel(true)
            throw error
        } catch (error: ExecutionException) {
            throw error.cause ?: error
        }
        return Incoming(response.statusCode(), response.headers().map(), response.body())
    }

    companion object {
        /** More than the landing's script, far less than memory. */
        const val MAX_BODY = 8L * 1024 * 1024
    }
}

data class LiveCheckOptions(
    val sender: Sender = JdkSender(),
    val now: () -> Long = System::currentTimeMillis,
    /** Says the notice, then waits; the terminal's pause, so Ctrl-C ends it from the notice on. */
    val sleep: (Long, () -> Unit) -> Unit = { millis, notice ->
        notice()
        Thread.sleep(millis)
    },
    val answerWait: Duration = Duration.ofSeconds(30),
    /** This run made a new BETTER_AUTH_SECRET, which production may not have yet. */
    val madeNewSecret: Boolean = false,
    val env: Map<String, String> = System.getenv(),
    /** The JVM's system properties, which JAVA_TOOL_OPTIONS and JDK_JAVA_OPTIONS can set. */
    val property: (String) -> String? = System::getProperty,
) {
    fun withNewSecret(made: Boolean) = copy(madeNewSecret = made)
}

/** A problem the owner can fix; the message says what to do. */
open class LiveCheckError(message: String) : RuntimeException(message)

/** An answer that shows the two databases differ, though not which one is wrong. */
class OtherDatabase(found: String, databaseUrl: String, more: String = "") : LiveCheckError(
    "$found Vercel's DATABASE_URL must point at the same database as DATABASE_URL_UNPOOLED here (${hostOf(databaseUrl)})." +
        " Fix the wrong one. If it is Vercel's, redeploy, $RECHECK; if it is this one, run this command again.$more",
)

/** No answer came back: the request failed or timed out. */
class NoAnswer(baseUrl: String, val why: String) :
    LiveCheckError("Can't reach $baseUrl ($why). Check BETTER_AUTH_URL here and that the sign-in host is up, $RECHECK.")

enum class LiveResult { PASSED, FAILED, OTHER_DATABASE }

const val RECHECK = "then run npm run owner:check"
private const val START_OR_DATABASE =
    " In those logs, \"Sign-in failed to start.\" or \"Unhandled API error.\" means a start-up or database" +
        " problem, such as missing tables (npm run db:migrate, then redeploy)."
private const val MAYBE_SIGNED_IN = "production may have signed in anyway: run npm run owner:sign-out"
private const val UNREADABLE_LINE = "Sign-in: BETTER_AUTH_SECRET can't read the owner's TOTP secret"

/**
 * Signs in to BETTER_AUTH_URL the way the browser does, to show that production can use what the
 * owner scripts wrote. It never prints the password, the secret or a cookie.
 */
object LiveCheck {
    const val USER_AGENT = "TheWeb owner live check"
    const val WAITING = "Waiting for the next code (up to 30 s)."
    const val HOSTNAME_CHECK_OFF = "jdk.internal.httpclient.disableHostnameVerification"
    private const val MAX_OFFSET = 2 * 60_000L

    /** The longest wait right clocks can need: this computer's up to MAX_OFFSET ahead at setup, then two steps. */
    private const val MAX_WAIT = MAX_OFFSET + 2 * Totp.PERIOD_MS
    private val LOOPBACK_HOSTS = setOf("localhost", "127.0.0.1", "[::1]")
    private val PRINTABLE = Regex("[A-Za-z0-9_:.-]{1,128}")
    private val DIGITS = Regex("[0-9]{1,10}")
    private val SCRIPT = Regex("<script\\b[^>]*\\ssrc=\"(/assets/[^\"]*)\"")
    private val SCRIPT_PATH = Regex("/assets/[A-Za-z0-9._-]{1,200}\\.js")
    private val ORIGIN = Regex("https?://[a-z0-9.-]+(?::[0-9]{1,5})?|https?://\\[[0-9a-f:.]+](?::[0-9]{1,5})?")

    private class Answer(
        val status: Int,
        val key: String,
        val body: JsonObject,
        val empty: Boolean,
        val retryAfter: String?,
        val requestId: String,
        /** Production's clock minus this computer's, from the Date header. */
        val offset: Long?,
        val text: String,
        val contentType: String?,
    )

    /** A value from the site if it is safe to print (no spaces, line breaks or terminal escapes), else "". */
    fun printable(value: String?): String = if (value != null && PRINTABLE.matches(value)) value else ""

    /** Why the check can't send anything to `baseUrl` from this shell, or null if it can. */
    fun cantSend(baseUrl: String, options: LiveCheckOptions): String? {
        if (options.env["NODE_TLS_REJECT_UNAUTHORIZED"] == "0") {
            return "NODE_TLS_REJECT_UNAUTHORIZED=0 turns off certificate checks, so nothing was sent. Unset it, $RECHECK."
        }
        if (options.property(HOSTNAME_CHECK_OFF) != null) {
            return "The Java setting $HOSTNAME_CHECK_OFF turns off the check that the certificate is for the host, so nothing was sent." +
                " Remove it from JAVA_TOOL_OPTIONS or JDK_JAVA_OPTIONS, $RECHECK."
        }
        val uri = URI(baseUrl)
        if (uri.scheme == "http" && uri.host !in LOOPBACK_HOSTS) {
            return "This check would look ${uri.host} up in DNS and send the password there over http, so nothing was sent." +
                " Sign in at $baseUrl/sign-in in a browser instead."
        }
        return null
    }

    /** Asks before it sends anything, runs the check and says how it went. */
    fun report(config: ScriptConfig, password: String, totpSecret: String, lastStep: () -> Long?, prompts: Prompts, options: LiveCheckOptions): LiveResult {
        cantSend(config.baseUrl, options)?.let {
            prompts.say("\nThe live check didn't run. $it")
            return LiveResult.FAILED
        }
        val host = URI(config.baseUrl).rawAuthority
        prompts.say(
            "\nChecking that ${config.baseUrl} signs ${config.ownerEmail} in with this setup. It sends the password and a" +
                " TOTP code there, signs in once as the browser does, then signs out. That sends an \"Owner sign-in\" email if" +
                " alerts are set up, and uses one of the ${Budget.SIGN_IN.perHour} sign-ins allowed each hour.",
        )
        if (prompts.ask("Type $host to send them there: ") != host) {
            prompts.say("\nNot confirmed, so nothing was sent. If BETTER_AUTH_URL here is wrong, fix it, $RECHECK.")
            return LiveResult.FAILED
        }
        try {
            check(config, password, totpSecret, lastStep, prompts::say, options)
        } catch (error: LiveCheckError) {
            prompts.say("\nThe check failed. ${error.message}")
            return if (error is OtherDatabase) LiveResult.OTHER_DATABASE else LiveResult.FAILED
        }
        prompts.say("Production signed in with the password and a TOTP code, then signed out again.")
        return LiveResult.PASSED
    }

    /**
     * Signs in with the password and a code from the TOTP secret for a step after the last one
     * accepted, which `lastStep` reads from the database, reads /api/me and the landing's script,
     * then signs out and makes sure the session is gone. Throws a LiveCheckError that says what to fix.
     */
    fun check(config: ScriptConfig, password: String, totpSecret: String, lastStep: () -> Long?, say: (String) -> Unit, options: LiveCheckOptions) {
        val baseUrl = config.baseUrl
        cantSend(baseUrl, options)?.let { throw LiveCheckError(it) }
        // A step this far ahead would be refused after the password step at any clock offset allowed.
        lastStep()?.let { stored ->
            val ahead = (stored + 1) * Totp.PERIOD_MS - options.now()
            if (ahead > MAX_WAIT + MAX_OFFSET) {
                throw LiveCheckError(
                    "The last TOTP code this database accepted is ahead of this computer's clock: the next code works only in" +
                        " ${seconds(ahead)} s, so nothing was sent. If this computer's clock is behind, set it to the real time;" +
                        " otherwise wait that long, $RECHECK.",
                )
            }
        }
        val cookies = LinkedHashMap<String, String>()
        fun cookieHeader() = cookies.entries.joinToString("; ") { "${it.key}=${it.value}" }

        fun call(method: String, path: String, body: Map<String, Any?>? = null, cookie: String = cookieHeader()): Answer {
            val headers = linkedMapOf("origin" to baseUrl, "user-agent" to USER_AGENT)
            if (body != null) headers["content-type"] = "application/json"
            if (cookie.isNotEmpty()) headers["cookie"] = cookie
            val response = try {
                // A redirect would send the password on to another address, so none is followed.
                options.sender.send(Outgoing(method, URI(baseUrl + path), headers, body?.let(JsonWriter::write)), options.answerWait)
            } catch (error: IOException) {
                throw NoAnswer(baseUrl, reason(error, options.answerWait))
            } catch (error: TimeoutException) {
                throw NoAnswer(baseUrl, reason(error, options.answerWait))
            }
            // Cookies as the browser keeps them, whatever their names (__Secure- on https).
            for (setCookie in response.all("set-cookie")) {
                val pair = setCookie.substringBefore(';')
                val name = pair.substringBefore('=').trim()
                val value = pair.substringAfter('=', "")
                if (value.isEmpty()) cookies.remove(name) else cookies[name] = value
            }
            if (response.status in 300..399) {
                val target = originOf(response.header("location").orEmpty(), baseUrl)
                throw LiveCheckError(
                    if (target == null || target == baseUrl) {
                        "$baseUrl answered ${response.status}, a redirect the check doesn't follow. Check that BETTER_AUTH_URL here is the sign-in host, $RECHECK."
                    } else {
                        "$baseUrl redirects to $target. Set BETTER_AUTH_URL to the address the sign-in host answers at, here and in Vercel" +
                            " (redeploy if you change Vercel's), $RECHECK."
                    },
                )
            }
            val fields = fieldsOf(response.body)
            val date = response.header("date")?.let(::parseDate)
            return Answer(
                status = response.status,
                key = "${response.status} ${printable((fields["code"] as? JsonString)?.value)}",
                body = fields,
                empty = response.body.isEmpty(),
                retryAfter = response.header("x-retry-after"),
                requestId = printable(response.header("x-vercel-id")),
                offset = date?.let { it - options.now() },
                text = response.body,
                contentType = response.header("content-type"),
            )
        }

        fun <T> unanswered(work: () -> T): T? = try {
            work()
        } catch (_: LiveCheckError) {
            null
        }

        /** Ends the check's session; whether it made sure the session is gone. */
        fun signedOut(): Boolean {
            val session = cookieHeader()
            val out = unanswered { call("POST", "/api/auth/sign-out", emptyMap()) }
            // A sign-out can answer 200 and keep the session, so /api/me tries the old cookie.
            val after = if (out?.status == 200) unanswered { call("GET", "/api/me", cookie = session) } else null
            return after?.key == "401 signed_out"
        }

        val signIn = call("POST", "/api/auth/sign-in/email", mapOf("email" to config.ownerEmail, "password" to password))
        if (signIn.status != 200) throw passwordStepProblem(signIn, config)
        if (signIn.body["twoFactorRedirect"] != JsonBool(true)) {
            if (signIn.body["token"] !is JsonString) throw LiveCheckError(answered("password step", signIn))
            // owner:sign-out uses this terminal's database, which isn't production's.
            val stuck = if (signedOut()) {
                ""
            } else {
                "\nThe check couldn't sign its own session out. It is in production's database, where /api/me refuses it" +
                    " without TOTP, and it ends within 24 hours."
            }
            throw OtherDatabase("Production signed in with the password alone, so this account has no TOTP in its database.", config.databaseUrl, stuck)
        }
        val methods = signIn.body["twoFactorMethods"]
        if (methods is JsonArray && JsonString("totp") !in methods.items) {
            throw OtherDatabase("Production's database has no TOTP set up for this account.", config.databaseUrl)
        }

        // The code for production's clock, so this computer's doesn't matter, within MAX_OFFSET.
        val offset = signIn.offset ?: 0
        if (Math.abs(offset) > MAX_OFFSET) {
            throw LiveCheckError(
                "Production's clock and this computer's differ by ${Math.round(Math.abs(offset) / 1000.0)} s, so no TOTP code was sent." +
                    " Set this computer's clock to the real time, $RECHECK. If it is right, check that BETTER_AUTH_URL here is the sign-in host.",
            )
        }
        // Read only now, so a sign-in while the host prompt waited doesn't make this code a used one.
        val step = codeStep(lastStep(), offset, say, options)
        val code = Totp.code(Totp.key(totpSecret), step)
        val verified = try {
            call("POST", "/api/auth/two-factor/verify-totp", mapOf("code" to code))
        } catch (error: NoAnswer) {
            throw LiveCheckError("The code step's answer was lost (${error.why}), so $MAYBE_SIGNED_IN, $RECHECK.")
        }
        if (verified.status != 200) throw codeStepProblem(verified, signIn.offset == null, config.databaseUrl, options.madeNewSecret)

        val problems = ArrayList<String>()
        val me = try {
            call("GET", "/api/me")
        } catch (error: LiveCheckError) {
            problems.add(error.message!!)
            null
        }
        if (me != null && me.status != 200) problems.add(ownerCheckProblem(me, config.ownerEmail))
        /** /, as the owner sees it, and the first script it names: a landing out of step with the static build has none. */
        fun landingProblem(): String? {
            val landing = try {
                call("GET", "/")
            } catch (error: LiveCheckError) {
                return error.message
            }
            if (landing.status != 200) return answered("landing page", landing)
            val path = SCRIPT.find(landing.text)?.groupValues?.get(1)
            if (path == null || !SCRIPT_PATH.matches(path)) {
                return "The landing page names no /assets/ script, so it isn't the app's build. Check that BETTER_AUTH_URL here" +
                    " is the sign-in host and that the deployment finished, $RECHECK."
            }
            val script = try {
                call("GET", path)
            } catch (error: LiveCheckError) {
                return error.message
            }
            return when {
                script.status != 200 -> "The landing page's script answered ${script.key.trim()}${idOf(script)}, so the landing is out of step" +
                    " with the static build. Redeploy, $RECHECK."
                !isJavaScript(script.contentType) -> "The landing page's script didn't come back as JavaScript${idOf(script)}, so the landing" +
                    " is out of step with the static build. Redeploy, $RECHECK."
                else -> null
            }
        }
        if (me?.status == 200) landingProblem()?.let(problems::add)
        if (!signedOut()) problems.add("The check couldn't sign its own session out: run npm run owner:sign-out.")
        if (problems.isNotEmpty()) throw LiveCheckError(problems.joinToString("\n"))
    }

    /**
     * Codes work once: a step after the last one accepted, by production's clock. When that is the
     * next step, it waits for it, up to MAX_WAIT.
     */
    private fun codeStep(lastStep: Long?, offset: Long, say: (String) -> Unit, options: LiveCheckOptions): Long {
        val productionNow = options.now() + offset
        val current = Totp.step(productionNow)
        if (lastStep == null || lastStep < current) return current
        val target = lastStep + 1
        val wait = target * Totp.PERIOD_MS - productionNow
        if (wait > MAX_WAIT) {
            throw LiveCheckError(
                "The last TOTP code this database accepted is ahead of production's clock: the next code works only in" +
                    " ${seconds(wait)} s, so no TOTP code was sent. Wait that long, $RECHECK.",
            )
        }
        options.sleep(wait) { say(if (wait <= Totp.PERIOD_MS) WAITING else "Waiting for the next code (up to ${seconds(wait)} s).") }
        return target
    }

    private fun seconds(millis: Long) = (millis + 999) / 1000

    /** Whether a landing script's Content-Type is JavaScript's. */
    private fun isJavaScript(contentType: String?): Boolean =
        contentType?.lowercase(Locale.ROOT)?.substringBefore(';')?.trim() in setOf("text/javascript", "application/javascript")

    private fun reason(error: Throwable, wait: Duration): String {
        val causes = generateSequence(error) { it.cause }.toList()
        return when {
            causes.any { it is TimeoutException || it is HttpTimeoutException } -> "no answer in ${JsonWriter.number(wait.toMillis() / 1000.0)} s"
            causes.any { it is UnresolvedAddressException || it is UnknownHostException } -> "host not found"
            // The JDK's client gives a refused port no message.
            causes.any { it is ConnectException } -> causes.firstNotNullOfOrNull { it.message?.takeIf(String::isNotBlank) }?.let(::plainText) ?: "connection refused"
            else -> causes.firstNotNullOfOrNull { it.message?.takeIf(String::isNotBlank) }?.let(::plainText) ?: error.javaClass.simpleName
        }
    }

    /** A message from the JDK, cut to printable ASCII, since a site can shape some of it. */
    private fun plainText(text: String): String = text.filter { it in ' '..'~' }.take(120)

    private fun fieldsOf(text: String): JsonObject = try {
        StrictJson.parse(text) as? JsonObject
    } catch (_: RuntimeException) {
        null
    } ?: JsonObject(LinkedHashMap())

    private fun parseDate(text: String): Long? = try {
        ZonedDateTime.parse(text, DateTimeFormatter.RFC_1123_DATE_TIME).toInstant().toEpochMilli()
    } catch (_: DateTimeParseException) {
        null
    }

    /** The origin a Location names, printable, or null for one it can't read. */
    private fun originOf(location: String, baseUrl: String): String? = try {
        val target = URI(baseUrl).resolve(URI(location))
        val scheme = target.scheme?.lowercase(Locale.ROOT)
        val host = target.host?.lowercase(Locale.ROOT)
        if (scheme == null || host == null) {
            null
        } else {
            val defaultPort = if (scheme == "https") 443 else 80
            val origin = "$scheme://$host" + if (target.port == -1 || target.port == defaultPort) "" else ":${target.port}"
            origin.takeIf { ORIGIN.matches(it) }
        }
    } catch (_: URISyntaxException) {
        null
    } catch (_: IllegalArgumentException) {
        null
    }

    private fun waitText(retryAfter: String?): String {
        val seconds = retryAfter?.takeIf { DIGITS.matches(it) }?.toLong()
        if (seconds == null || seconds < 1) return "a few minutes"
        return if (seconds > 60) "${(seconds + 59) / 60} minutes" else "$seconds s"
    }

    private fun idOf(answer: Answer) = if (answer.requestId.isNotEmpty()) " (Vercel request ID ${answer.requestId})" else ""

    /** For answers the check doesn't expect: what came back, and where to look. */
    private fun answered(step: String, answer: Answer): String {
        val look = if (answer.status >= 500) {
            "Vercel's runtime logs may say why; fix that"
        } else {
            "Check that BETTER_AUTH_URL here is the sign-in host, and that no Vercel Firewall rule refuses the check"
        }
        return "The $step answered ${answer.key.trim()}${idOf(answer)}. $look, $RECHECK."
    }

    private fun stepAnswered(step: String, answer: Answer): String {
        val problem = answered(step, answer)
        return if (answer.status >= 500) "$problem$START_OR_DATABASE" else problem
    }

    private fun passwordStepProblem(answer: Answer, config: ScriptConfig): LiveCheckError {
        val url = config.baseUrl
        when (answer.key) {
            "401 INVALID_EMAIL_OR_PASSWORD" ->
                return OtherDatabase("Production refused the password for ${config.ownerEmail}, though this database accepts it.", config.databaseUrl)
            "403 INVALID_ORIGIN" -> return LiveCheckError(
                "Production refused requests from $url. Vercel's BETTER_AUTH_URL must be $url, the same as here." +
                    " Fix the wrong one (redeploy if it is Vercel's), $RECHECK.",
            )
        }
        if (answer.status == 503 && answer.body["error"] == JsonString("Sign-in is not configured.")) {
            return LiveCheckError(
                "Production isn't running with these settings: it answers \"Sign-in is not configured.\"${idOf(answer)}." +
                    " Set BETTER_AUTH_URL, BETTER_AUTH_SECRET, DATABASE_URL and AUTH_OWNER_EMAIL in Vercel (Production)," +
                    " redeploy, $RECHECK. If they are set, Vercel's runtime logs name the one that is missing or wrong.",
            )
        }
        if (answer.status == 404) {
            return LiveCheckError(
                "$url answered 404 for sign-in. Check that BETTER_AUTH_URL here is the sign-in host, not the public site," +
                    " which has no sign-in API, $RECHECK.",
            )
        }
        if (answer.status == 429) {
            return LiveCheckError("Production is limiting sign-ins right now. Wait ${waitText(answer.retryAfter)}, $RECHECK.")
        }
        return LiveCheckError(stepAnswered("password step", answer))
    }

    private fun codeStepProblem(answer: Answer, ownClock: Boolean, databaseUrl: String, madeNewSecret: Boolean): LiveCheckError {
        when (answer.key) {
            "401 INVALID_CODE" -> return OtherDatabase(
                "Production refused the TOTP code, so most likely its database has another TOTP key for this account.",
                databaseUrl,
                (
                    if (ownClock) {
                        " Production's answer had no Date header, so the code came from this computer's clock: check that it is within 30 s of the real time."
                    } else {
                        ""
                    }
                    ) +
                    " The refused code counts toward the lock: 10 wrong codes in a row lock the code step for 15 minutes." +
                    " If a \"Wrong sign-in code\" email arrives, it came from this check.",
            )
            "400 TOTP_NOT_ENABLED" -> return OtherDatabase("Production's database has no TOTP set up for this account.", databaseUrl)
            "429 ACCOUNT_TEMPORARILY_LOCKED" -> return LiveCheckError(
                "Production locked the code step after 10 wrong codes. Wait up to 15 minutes, then run npm run owner:check." +
                    " If neither you nor owner:check sent those codes, follow Recovery in docs/owner-sign-in.md.",
            )
        }
        // The server's 500 for a TOTP secret it can't decrypt has no body.
        if (answer.status == 500 && answer.empty && madeNewSecret) {
            return LiveCheckError(
                "Production couldn't check the code${idOf(answer)}. Most likely it doesn't run with the new BETTER_AUTH_SECRET" +
                    " yet: the redeploy may not be live, or Vercel's value isn't exactly the new one. Vercel's runtime logs then say" +
                    " \"$UNREADABLE_LINE\". Once the redeploy with the new value is Ready, run" +
                    " npm run owner:check and paste that value when it asks." +
                    " If the logs show a database error for this request instead, fix that, $RECHECK.",
            )
        }
        if (answer.status == 500 && answer.empty) {
            return LiveCheckError(
                "Production couldn't check the code${idOf(answer)}. Most likely its BETTER_AUTH_SECRET isn't this terminal's, which" +
                    " encrypted the TOTP secret; Vercel's runtime logs then say \"$UNREADABLE_LINE\"." +
                    " To fix it, copy this terminal's BETTER_AUTH_SECRET into Vercel exactly (Production), redeploy, $RECHECK." +
                    " That locks out premium and member accounts registered with Vercel's value." +
                    " Keep this terminal's value in your password manager too, so only one secret exists." +
                    " If the logs show a database error for this request instead, fix that, $RECHECK.",
            )
        }
        if (answer.status == 429) {
            return LiveCheckError("Production is limiting code checks right now. Wait ${waitText(answer.retryAfter)}, $RECHECK.")
        }
        val problem = stepAnswered("code step", answer)
        // A gateway that gave up waiting, maybe after production made the session.
        return LiveCheckError(if (answer.status == 502 || answer.status == 504) "$problem Also, $MAYBE_SIGNED_IN." else problem)
    }

    private fun ownerCheckProblem(answer: Answer, email: String): String {
        if (answer.key == "403 not_allowed") {
            return "Production signed in, but /api/me refused the account: Vercel's AUTH_OWNER_EMAIL isn't $email," +
                " this account's email. Set Vercel's to $email, redeploy, $RECHECK."
        }
        return answered("/api/me check", answer)
    }
}
