package com.gahyki.theweb.cli

import com.gahyki.theweb.crypto.CookieSigner
import com.gahyki.theweb.crypto.PasswordHash
import com.gahyki.theweb.crypto.RandomText
import com.gahyki.theweb.crypto.SecretBox
import com.gahyki.theweb.crypto.Totp
import com.gahyki.theweb.crypto.Unreadable
import com.gahyki.theweb.db.toTimestamp
import com.gahyki.theweb.http.AuthCookies
import com.gahyki.theweb.http.Cookies
import com.gahyki.theweb.json.JsonObject
import com.gahyki.theweb.json.JsonString
import com.gahyki.theweb.json.JsonWriter
import com.gahyki.theweb.json.StrictJson
import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import org.springframework.jdbc.core.simple.JdbcClient
import java.net.InetSocketAddress
import java.time.Clock
import java.time.Duration
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

/**
 * A stand-in for production's sign-in API on 127.0.0.1, over a test database: the answers the
 * live check reads, as Kotlin's server gives them, with codes single-use. With `typeScript`, it
 * gives the one answer of the TypeScript backend, a rollback away, that differs: a session for the
 * password alone of an account without TOTP. It is no copy of either server; the hosting
 * section's tests run the live check against the real one.
 */
class FakeProduction(
    @Volatile var jdbc: JdbcClient,
    @Volatile var secret: String,
    private val clock: Clock,
    @Volatile var ownerEmail: String = OWNER_EMAIL,
) : AutoCloseable {
    @Volatile var configured = true

    @Volatile var typeScript = false

    /** Requests answered so far. */
    val requests = AtomicInteger()

    /** Production's own BETTER_AUTH_URL; null means this server's address. */
    @Volatile var baseUrlSetting: String? = null

    /** A sign-out that answers 200 but keeps the session, as a database that drops the delete would. */
    @Volatile var keepsSessionsOnSignOut = false

    /** The landing's script, or null for a build that lost it. */
    @Volatile var script: String? = "/assets/index-a1B2c3.js"

    @Volatile var scriptType = "text/javascript; charset=utf-8"

    /** False for a landing that names a script the static build no longer has. */
    @Volatile var scriptServed = true

    /** Lines production logged, as Vercel's runtime logs would show them. */
    val logged = CopyOnWriteArrayList<String>()

    private val pending = ConcurrentHashMap<String, String>()
    private val random = RandomText()
    private val hasher = PasswordHash()
    private val server: HttpServer = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
        executor = Executors.newVirtualThreadPerTaskExecutor()
        createContext("/") { exchange -> exchange.use { handle(it) } }
        start()
    }

    val baseUrl: String get() = "http://127.0.0.1:${server.address.port}"
    val host: String get() = "127.0.0.1:${server.address.port}"

    /** A new deployment: the same database with other settings. */
    fun redeploy(secret: String = this.secret, ownerEmail: String = this.ownerEmail) {
        this.secret = secret
        this.ownerEmail = ownerEmail
    }

    override fun close() {
        server.stop(0)
    }

    private val prefix: String get() = if ((baseUrlSetting ?: baseUrl).startsWith("https://")) "__Secure-" else ""
    private val signer: CookieSigner get() = CookieSigner(secret)
    private val names: AuthCookies get() = AuthCookies(prefix, prefix.isNotEmpty())

    private class Reply(val status: Int, val body: String, val type: String = "application/json", val cookies: List<String> = emptyList())

    private fun handle(exchange: HttpExchange) {
        requests.incrementAndGet()
        val reply = try {
            route(exchange)
        } catch (error: Exception) {
            logged.add("Unhandled API error. ${error.message}")
            Reply(500, "")
        }
        val headers = exchange.responseHeaders
        if (reply.body.isNotEmpty()) headers.set("Content-Type", reply.type)
        for (cookie in reply.cookies) headers.add("Set-Cookie", cookie)
        if (reply.status == 302) headers.set("Location", "/sign-in")
        val bytes = reply.body.toByteArray(Charsets.UTF_8)
        exchange.sendResponseHeaders(reply.status, if (bytes.isEmpty()) -1 else bytes.size.toLong())
        if (bytes.isNotEmpty()) exchange.responseBody.write(bytes)
    }

    private fun json(status: Int, vararg pairs: Pair<String, Any?>, cookies: List<String> = emptyList()) =
        Reply(status, JsonWriter.write(linkedMapOf(*pairs)), cookies = cookies)

    private fun authError(status: Int, message: String, code: String) = json(status, "message" to message, "code" to code)

    private fun route(exchange: HttpExchange): Reply {
        val path = exchange.requestURI.rawPath
        val method = exchange.requestMethod
        val cookies = Cookies.parse(exchange.requestHeaders.getFirst("Cookie"))
        val auth = path.startsWith("/api/auth/") || path == "/api/me"
        if (auth && !configured) {
            return if (path == "/api/me") json(503, "error" to "Sign-in is not configured.", "code" to "not_configured") else json(503, "error" to "Sign-in is not configured.")
        }
        if (method == "POST" && exchange.requestHeaders.getFirst("Origin") != (baseUrlSetting ?: baseUrl)) {
            return authError(403, "Invalid origin", "INVALID_ORIGIN")
        }
        val body = if (method == "POST") StrictJson.parse(exchange.requestBody.readAllBytes().toString(Charsets.UTF_8)) as JsonObject else null
        fun text(name: String) = (body?.get(name) as? JsonString)?.value
        val session = signer.verify(cookies["${prefix}better-auth.session_token"])?.let(::liveSession)
        return when ("$method $path") {
            "POST /api/auth/sign-in/email" -> signIn(text("email").orEmpty(), text("password").orEmpty())
            "POST /api/auth/two-factor/verify-totp" -> verify(signer.verify(cookies["${prefix}better-auth.two_factor"]), text("code").orEmpty())
            "GET /api/me" -> me(session)
            "POST /api/auth/sign-out" -> {
                val token = signer.verify(cookies["${prefix}better-auth.session_token"])
                if (token != null && !keepsSessionsOnSignOut) jdbc.sql("""delete from "session" where "token" = ?""").param(token).update()
                json(200, "success" to true, cookies = listOf(names.expire("${prefix}better-auth.session_token")))
            }
            "GET /" -> if (session == null) {
                Reply(302, "")
            } else {
                Reply(200, "<!doctype html><html><head>${script?.let { "<script type=\"module\" crossorigin src=\"$it\"></script>" } ?: ""}</head></html>", "text/html; charset=utf-8")
            }
            else -> if (method == "GET" && path == script && scriptServed) Reply(200, "export {};", scriptType) else json(404, "error" to "Not found.")
        }
    }

    private class Account(val id: String, val email: String, val role: String?, val twoFactorEnabled: Boolean?)

    private fun account(where: String, value: String): Account? =
        jdbc.sql("""select "id", "email", "role", "twoFactorEnabled" from "user" where $where = ?""").param(value)
            .query { rs, _ -> Account(rs.getString(1), rs.getString(2), rs.getString(3), rs.getObject(4) as Boolean?) }
            .list().firstOrNull()

    private fun liveSession(token: String): String? =
        jdbc.sql("""select "userId" from "session" where "token" = ? and "expiresAt" >= ?""").params(token, clock.instant().toTimestamp())
            .query(String::class.java).list().firstOrNull()

    private fun newSession(userId: String, twoFactorVerified: Boolean): String {
        val token = random.id()
        val now = clock.instant()
        jdbc.sql(
            """insert into "session" ("id", "expiresAt", "token", "createdAt", "updatedAt", "ipAddress", "userAgent", "userId", "twoFactorVerified")
               values (?, ?, ?, ?, ?, '', '', ?, ?)""",
        ).params(random.id(), now.plus(Duration.ofDays(1)).toTimestamp(), token, now.toTimestamp(), now.toTimestamp(), userId, twoFactorVerified).update()
        return names.set("${prefix}better-auth.session_token", signer.sign(token), 86400)
    }

    private fun signIn(email: String, password: String): Reply {
        val user = account("\"email\"", email.lowercase())
        val hash = user?.let {
            jdbc.sql("""select "password" from "account" where "userId" = ? and "providerId" = 'credential'""").param(it.id).query(String::class.java).list().firstOrNull()
        }
        if (user == null || hash == null || !hasher.verify(password, hash)) {
            return authError(401, "Invalid email or password", "INVALID_EMAIL_OR_PASSWORD")
        }
        if (user.twoFactorEnabled != true && typeScript) {
            return json(200, "redirect" to false, "token" to "hidden", "user" to linkedMapOf("email" to user.email), cookies = listOf(newSession(user.id, false)))
        }
        val verified = jdbc.sql("""select count(*) from "twoFactor" where "userId" = ? and "verified" = true""").param(user.id).query(Int::class.java).single() > 0
        val id = "2fa-" + random.text(20)
        pending[id] = user.id
        return json(
            200,
            "twoFactorRedirect" to true,
            "twoFactorMethods" to if (verified) listOf("totp") else emptyList(),
            cookies = listOf(names.set("${prefix}better-auth.two_factor", signer.sign(id), 600)),
        )
    }

    private fun verify(pendingId: String?, code: String): Reply {
        val userId = pendingId?.let(pending::get) ?: return authError(401, "Invalid two factor cookie", "INVALID_TWO_FACTOR_COOKIE")
        val row = jdbc.sql("""select "id", "secret", "verified", "lockedUntil", "lastAcceptedStep" from "twoFactor" where "userId" = ?""").param(userId)
            .query { rs, _ -> listOf(rs.getString(1), rs.getString(2), rs.getObject(3), rs.getTimestamp(4)?.toInstant(), rs.getObject(5)) }
            .list().firstOrNull()
        if (row == null || row[2] == false) return authError(400, "TOTP not enabled", "TOTP_NOT_ENABLED")
        val lockedUntil = row[3] as java.time.Instant?
        if (lockedUntil != null && lockedUntil > clock.instant()) {
            return authError(429, "Too many failed verification attempts. Your account is temporarily locked. Please try again later.", "ACCOUNT_TEMPORARILY_LOCKED")
        }
        val totpSecret = try {
            SecretBox(secret).decrypt(row[1] as String)
        } catch (_: Unreadable) {
            logged.add("Sign-in: BETTER_AUTH_SECRET can't read the owner's TOTP secret; it isn't the secret used at setup. See Recovery in docs/owner-sign-in.md.")
            return Reply(500, "")
        }
        val step = Totp.verify(Totp.key(totpSecret), code, clock.millis())
        val accepted = step != null &&
            jdbc.sql("""update "twoFactor" set "lastAcceptedStep" = ?, "failedVerificationCount" = 0, "lockedUntil" = null where "id" = ? and ("lastAcceptedStep" is null or "lastAcceptedStep" < ?)""")
                .params(step, row[0]!!, step).update() == 1
        if (!accepted) {
            jdbc.sql(
                """update "twoFactor" set "failedVerificationCount" = "failedVerificationCount" + 1,
                   "lockedUntil" = case when "failedVerificationCount" + 1 >= 10 then ? else "lockedUntil" end where "id" = ?""",
            ).params(clock.instant().plus(Duration.ofMinutes(15)).toTimestamp(), row[0]!!).update()
            return authError(401, "Invalid code", "INVALID_CODE")
        }
        pending.remove(pendingId)
        return json(200, "user" to linkedMapOf("id" to userId), cookies = listOf(newSession(userId, true), names.expire("${prefix}better-auth.two_factor")))
    }

    private fun me(userId: String?): Reply {
        val user = userId?.let { account("\"id\"", it) } ?: return json(401, "error" to "Sign in to continue.", "code" to "signed_out")
        val allowed = (user.role == "owner" && user.email == ownerEmail) || (user.role in setOf("member", "premium") && user.email != ownerEmail)
        if (!allowed) return json(403, "error" to "This account is not allowed here.", "code" to "not_allowed")
        return json(200, "email" to user.email, "role" to user.role, "menu" to emptyList<Any>())
    }

    companion object {
        const val OWNER_EMAIL = "owner@example.com"
    }
}
