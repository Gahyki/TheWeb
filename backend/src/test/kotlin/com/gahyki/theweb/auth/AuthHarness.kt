package com.gahyki.theweb.auth

import com.gahyki.theweb.account.AccountCheck
import com.gahyki.theweb.account.AccountResult
import com.gahyki.theweb.crypto.PasswordHash
import com.gahyki.theweb.http.BodyKind
import com.gahyki.theweb.http.Cookies
import com.gahyki.theweb.http.ErrorFamily
import com.gahyki.theweb.http.Guard
import com.gahyki.theweb.http.Reply
import com.gahyki.theweb.http.RouteSpec
import com.gahyki.theweb.json.JsonObject
import com.gahyki.theweb.json.JsonString
import com.gahyki.theweb.json.JsonWriter
import com.gahyki.theweb.json.obj
import com.gahyki.theweb.limits.Budget
import com.gahyki.theweb.limits.Budgets
import com.gahyki.theweb.support.Answer
import com.gahyki.theweb.support.Fixtures
import com.gahyki.theweb.support.FreshIps
import com.gahyki.theweb.support.MutableClock
import com.gahyki.theweb.support.TestApp
import com.gahyki.theweb.support.TestDatabase
import com.gahyki.theweb.support.TestEnv
import com.gahyki.theweb.support.TotpHelper
import com.gahyki.theweb.support.rateLimitKeys
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Primary
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.time.Duration
import java.util.concurrent.atomic.AtomicInteger

/** /api/me's account check on a stub path, since the site section owns /api/me. */
@TestConfiguration(proxyBeanMethods = false)
class AuthStubs {
    @Bean
    fun authMeStub(check: AccountCheck) = RouteSpec("GET", "/api/stub/auth-me", ErrorFamily.API, BodyKind.None, false, Guard.NONE) { call ->
        when (val result = check.check(call)) {
            is AccountResult.Allowed -> Reply.json(200, obj("email" to result.account.email, "role" to result.account.role.wire))
            is AccountResult.Refused -> result.reply()
        }
    }
}

/** Counts every password hash and check, so a test can see the work a sign-in did. */
class CountingPasswordHash : PasswordHash() {
    val hashes = AtomicInteger()
    val verifies = AtomicInteger()
    val dummies = AtomicInteger()

    override fun hash(password: String): String = super.hash(password).also { hashes.incrementAndGet() }

    override fun verify(password: String, stored: String): Boolean = super.verify(password, stored).also { verifies.incrementAndGet() }

    override fun verifyDummy(password: String) {
        dummies.incrementAndGet()
        super.verifyDummy(password)
    }
}

@TestConfiguration(proxyBeanMethods = false)
class WithCountingHash {
    @Bean
    @Primary
    fun countingPasswordHash(): CountingPasswordHash = CountingPasswordHash()
}

private val OPEN = Budget(1_000_000, 1_000_000)

/** Only the per-IP limits refuse. */
@TestConfiguration(proxyBeanMethods = false)
class WithOpenAuthBudgets {
    @Bean
    @Primary
    fun openAuthBudgets(): Budgets = Budgets(OPEN, OPEN, OPEN)
}

/** A code-check budget of 3 a minute, the rest open. */
@TestConfiguration(proxyBeanMethods = false)
class WithCodeBudgetOf3 {
    @Bean
    @Primary
    fun codeBudgetOf3(): Budgets = Budgets(OPEN, OPEN, Budget(3, 1_000))
}

/** A sign-in budget of 4 a minute and 6 an hour, the rest open. */
@TestConfiguration(proxyBeanMethods = false)
class WithSignInBudgetOf4 {
    @Bean
    @Primary
    fun signInBudgetOf4(): Budgets = Budgets(Budget(4, 6), OPEN, OPEN)
}

/** A sign-in budget of 5 a minute and 10 an hour, the rest open. */
@TestConfiguration(proxyBeanMethods = false)
class WithSignInBudgetOf5 {
    @Bean
    @Primary
    fun signInBudgetOf5(): Budgets = Budgets(Budget(5, 10), OPEN, OPEN)
}

/**
 * A signed-in test app on a fresh database, with X-Forwarded-For trusted (one hop), so each
 * request can come from its own client. Requests carry the sign-in origin unless told otherwise.
 */
class AuthHarness(
    env: Map<String, String> = emptyMap(),
    configs: List<Class<*>> = listOf(WithOpenAuthBudgets::class.java),
    val database: TestDatabase = TestDatabase.fresh(),
) : AutoCloseable {
    val app: TestApp = TestApp.start(
        TestEnv.signIn(database, mapOf("TRUST_PROXY_HOPS" to "1") + env),
        AuthStubs::class.java,
        *configs.toTypedArray(),
    )
    val fixtures = Fixtures(database.jdbc)

    /** BETTER_AUTH_URL's origin, which requests carry unless told otherwise. */
    val origin: String = env["BETTER_AUTH_URL"] ?: TestEnv.ORIGIN
    val clock: MutableClock = app.bean()
    val jdbc get() = database.jdbc
    private val http: HttpClient = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER).connectTimeout(Duration.ofSeconds(5)).build()
    private val ips = FreshIps("198.51")

    /** A client address no other request in the test used. */
    fun nextIp(): String = ips.next()

    /** Moved on before each request, so rows written by successive requests sort by their time. */
    @Volatile
    var tick: Duration = Duration.ZERO

    fun send(method: String, path: String, body: String?, headers: Map<String, String>): Answer {
        if (!tick.isZero) clock.advance(tick)
        val builder = HttpRequest.newBuilder(URI.create(app.baseUrl + path)).timeout(Duration.ofSeconds(30))
        for ((name, value) in headers) builder.header(name, value)
        builder.method(method, if (body == null) HttpRequest.BodyPublishers.noBody() else HttpRequest.BodyPublishers.ofString(body))
        val response = http.send(builder.build(), HttpResponse.BodyHandlers.ofByteArray())
        return Answer(response.statusCode(), response.headers().map().mapKeys { it.key.lowercase() }, response.body())
    }

    /** A JSON POST to /api/auth`path`, like the browser sends it. */
    fun post(
        path: String,
        body: Any? = emptyMap<String, Any?>(),
        cookie: String? = null,
        ip: String? = nextIp(),
        origin: String? = this.origin,
        userAgent: String? = null,
    ): Answer {
        val headers = linkedMapOf("Content-Type" to "application/json")
        if (origin != null) headers["Origin"] = origin
        if (ip != null) headers["X-Forwarded-For"] = ip
        if (cookie != null) headers["Cookie"] = cookie
        if (userAgent != null) headers["User-Agent"] = userAgent
        return send("POST", SignInPaths.BASE + path, if (body is String) body else JsonWriter.write(body), headers)
    }

    fun getSession(cookie: String? = null, ip: String? = nextIp()): Answer =
        send("GET", SignInPaths.BASE + SignInPaths.GET_SESSION, null, buildMap {
            if (cookie != null) put("Cookie", cookie)
            if (ip != null) put("X-Forwarded-For", ip)
        })

    /** /api/me's answer, through the account check. */
    fun me(cookie: String? = null): Answer = send("GET", "/api/stub/auth-me", null, if (cookie == null) emptyMap() else mapOf("Cookie" to cookie))

    /** The password step; its two_factor cookie as a Cookie header. */
    fun passwordStep(email: String, password: String, ip: String? = nextIp()): String =
        cookieHeader(post(SignInPaths.SIGN_IN, mapOf("email" to email, "password" to password), ip = ip))

    fun passwordStep(person: Fixtures.Person, ip: String? = nextIp()): String = passwordStep(person.email, person.password, ip)

    /** The code the person's app shows now, after moving the clock to a step no code has used yet. */
    fun freshCode(person: Fixtures.Person): String {
        clock.advance(Duration.ofSeconds(30))
        return TotpHelper.code(person.totpSecret, clock.instant())
    }

    /** A code that is wrong for every step the server accepts now. */
    fun wrongCode(person: Fixtures.Person): String {
        val now = com.gahyki.theweb.crypto.Totp.step(clock.millis())
        val near = (now - 1..now + 1).map { TotpHelper.code(person.totpSecret, it) }.toSet()
        return generateSequence(0) { it + 1 }.map { "%06d".format(it) }.first { it !in near }
    }

    data class SignedIn(val first: Answer, val second: Answer, val cookie: String)

    /** The password step, then a code: the code answer and the session cookie it set. */
    fun signIn(person: Fixtures.Person, path: String = SignInPaths.VERIFY_TOTP, code: String = freshCode(person), ip: String? = null): SignedIn {
        val first = post(SignInPaths.SIGN_IN, mapOf("email" to person.email, "password" to person.password), ip = ip ?: nextIp())
        val second = post(path, mapOf("code" to code), cookie = cookieHeader(first), ip = ip ?: nextIp())
        return SignedIn(first, second, cookieHeader(second))
    }

    fun twoFactorRow(userId: String): Map<String, Any?> = jdbc.sql(
        """select "failedVerificationCount", "lockedUntil", "lastAcceptedStep", "backupCodes" from "twoFactor" where "userId" = ?""",
    ).param(userId).query().singleRow()

    fun rateLimitKeys(): List<String> = jdbc.rateLimitKeys()

    override fun close() {
        app.close()
        database.close()
    }

    companion object {
        /** Set-Cookie's name=value pairs, leaving out cookies being cleared, as one Cookie header. */
        fun cookieHeader(answer: Answer): String = cookiesOf(answer).entries.joinToString("; ") { "${it.key}=${it.value}" }

        fun cookiesOf(answer: Answer): Map<String, String> = answer.setCookies
            .map { it.substringBefore(';') }
            .filter { it.substringAfter('=', "").isNotEmpty() }
            .associate { it.substringBefore('=') to it.substringAfter('=') }

        fun code(answer: Answer): String? = ((answer.json() as? JsonObject)?.get("code") as? JsonString)?.value

        /** `"<status> <code>"`, the key the SPA reads an answer by. */
        fun key(answer: Answer): String = "${answer.status} ${code(answer)}"

        /** The raw token a session cookie value signs. */
        fun tokenOf(cookie: String): String = Cookies.parse(cookie).values.first().substringBeforeLast('.')

        const val SESSION = "better-auth.session_token"
        const val TWO_FACTOR = "better-auth.two_factor"
    }
}
