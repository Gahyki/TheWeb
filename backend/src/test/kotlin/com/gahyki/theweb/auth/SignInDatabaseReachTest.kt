package com.gahyki.theweb.auth

import com.gahyki.theweb.auth.AuthHarness.Companion.cookieHeader
import com.gahyki.theweb.auth.AuthHarness.Companion.key
import com.gahyki.theweb.crypto.CookieSigner
import com.gahyki.theweb.json.JsonObject
import com.gahyki.theweb.support.Answer
import com.gahyki.theweb.support.LogCapture
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestInstance

/** Which sign-in requests reach the database, under an https BETTER_AUTH_URL as in production. */
@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class SignInDatabaseReachTest {
    private val site = "https://owner.example"
    private val harness = AuthHarness(mapOf("BETTER_AUTH_URL" to site, "APP_ORIGIN" to site, "ALLOWED_HOSTS" to "127.0.0.1"))
    private val db = harness.app.database
    private val owner = harness.fixtures.owner()
    private val session = "__Secure-better-auth.session_token"
    private val twoFactor = "__Secure-better-auth.two_factor"
    private val otherSigner = CookieSigner("another-secret-that-is-long-enough-0123456789")

    @AfterAll
    fun stop() = harness.close()

    @BeforeEach
    fun reset() {
        db.reset()
    }

    private fun post(path: String, body: Any, cookie: String?) = harness.post(path, body, cookie = cookie, origin = site)

    private fun limitRows() = harness.rateLimitKeys().size

    /** Cookies that name nothing this server signed: none, others, unsigned, forged, signed with another secret, or not a pending sign-in's. */
    private val unsigned = listOf(
        null,
        "theme=dark",
        "$twoFactor=x",
        "$session=x",
        "$twoFactor=x.${"A".repeat(43)}=",
        "$session=x.${"A".repeat(43)}=",
        "$session=${otherSigner.sign("A".repeat(32))}",
        "$twoFactor=${otherSigner.sign("2fa-" + "a".repeat(20))}",
        "$twoFactor=${harness.fixtures.signer.sign("x")}",
        "better-auth.session_token=${harness.fixtures.signer.sign("A".repeat(32))}",
    )

    @Test
    fun `H15 requests without a validly signed cookie get their answers with no database call and no limit row`() {
        val rows = limitRows()
        for (cookie in unsigned) {
            val label = cookie ?: "no cookie"
            val headers = if (cookie == null) emptyMap() else mapOf("Cookie" to cookie)
            for (path in listOf(SignInPaths.GET_SESSION, "${SignInPaths.GET_SESSION}?disableCookieCache=true")) {
                val answer = harness.send("GET", SignInPaths.BASE + path, null, headers)
                assertThat(answer.text).`as`("$label $path").isEqualTo("null")
                assertThat(answer.status).isEqualTo(200)
            }
            assertThat(post(SignInPaths.SIGN_OUT, emptyMap<String, Any>(), cookie).text).`as`(label).isEqualTo("""{"success":true}""")
            for ((path, code) in listOf(SignInPaths.VERIFY_TOTP to "123456", SignInPaths.VERIFY_BACKUP_CODE to "abcde-fghij")) {
                val answer = post(path, mapOf("code" to code), cookie)
                assertThat(answer.text).`as`("$label $path").isEqualTo("""{"message":"Invalid two factor cookie","code":"INVALID_TWO_FACTOR_COOKIE"}""")
                assertThat(answer.status).isEqualTo(401)
            }
            for ((path, body) in listOf("/account/name" to mapOf("firstName" to "Ada", "lastName" to "Lovelace"), "/account/delete" to mapOf("confirm" to "delete"))) {
                val answer = post(path, body, cookie)
                assertThat(answer.status to answer.text).`as`("$label $path").isEqualTo(401 to """{"error":"Sign in to continue.","code":"signed_out"}""")
            }
        }
        assertThat(db.connections).isZero()
        assertThat(limitRows()).isEqualTo(rows)
    }

    @Test
    fun `a self-deletion clears the Secure-prefixed cookies, as sign-out does`() {
        val member = harness.fixtures.person("secure-delete@example.com", "member")
        val cookie = "$session=${harness.fixtures.signer.sign(harness.fixtures.session(member.id, createdAt = harness.clock.instant()))}"
        val answer = post("/account/delete", mapOf("confirm" to "delete"), cookie)
        assertThat(answer.text).isEqualTo("""{"success":true}""")
        assertThat(answer.setCookies).containsExactly(
            "$session=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax",
            "__Secure-better-auth.session_data=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax",
            "__Secure-better-auth.dont_remember=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax",
        )
        assertThat(harness.jdbc.sql("""select count(*) from "user" where "id" = ?""").param(member.id).query(Int::class.java).single()).isZero()
    }

    @Test
    fun `H15 H16 a code check with only a live session cookie stops before the database`() {
        val token = harness.fixtures.session(owner.id)
        val cookie = "$session=${harness.fixtures.signer.sign(token)}"
        db.reset()
        for ((path, code) in listOf(SignInPaths.VERIFY_TOTP to "123456", SignInPaths.VERIFY_BACKUP_CODE to "abcde-fghij")) {
            assertThat(key(post(path, mapOf("code" to code), cookie))).isEqualTo("401 INVALID_TWO_FACTOR_COOKIE")
        }
        assertThat(db.connections).isZero()
    }

    @Test
    fun `a wrong method or path spelling is 404 without it`() {
        for ((method, path) in listOf(
            "POST" to "/api/auth/get-session",
            "GET" to "/api/auth/GET-SESSION",
            "GET" to "/api/auth/get-session/",
            "GET" to "/API/AUTH/get-session",
            "GET" to "/api/auth/sign-out",
            "GET" to "/api/auth/two-factor/verify-totp",
            "GET" to "/api/auth/sign-in/email",
        )) {
            val answer = harness.send(method, path, if (method == "POST") "{}" else null, mapOf("Origin" to site, "Cookie" to "$session=x", "Content-Type" to "application/json"))
            assertThat(answer.status).`as`("$method $path").isEqualTo(404)
            assertThat(answer.text).isEqualTo("""{"error":"Not found."}""")
        }
        assertThat(db.connections).isZero()
    }

    @Test
    fun `HEAD on get-session is another method, so it is 404 like any other`() {
        val token = harness.fixtures.session(owner.id)
        db.reset()
        val answer = harness.app.raw().request("HEAD", "/api/auth/get-session", listOf("Host: 127.0.0.1", "Cookie: $session=${harness.fixtures.signer.sign(token)}"))
        assertThat(answer.status).isEqualTo(404)
        assertThat(answer.body).isEmpty()
        assertThat(db.connections).isZero()
    }

    @Test
    fun `only the exact cookie names reach it`() {
        for ((path, cookie) in listOf(
            SignInPaths.SIGN_OUT to "better-auth-session_token=x",
            SignInPaths.SIGN_OUT to "$twoFactor=x",
            SignInPaths.SIGN_OUT to "theme=$session",
            SignInPaths.SIGN_OUT to session,
            SignInPaths.VERIFY_TOTP to "better-auth.two_factor=${harness.fixtures.signer.sign("2fa-" + "a".repeat(20))}",
        )) {
            post(path, if (path == SignInPaths.SIGN_OUT) emptyMap<String, Any>() else mapOf("code" to "123456"), cookie)
            assertThat(db.connections).`as`("$path $cookie").isZero()
        }
        val signed = harness.fixtures.signer.sign("A".repeat(32))
        val pending = harness.fixtures.signer.sign("2fa-" + "a".repeat(20))
        for ((path, cookie) in listOf(SignInPaths.SIGN_OUT to "$session=$signed", SignInPaths.VERIFY_TOTP to "$twoFactor=$pending")) {
            db.reset()
            post(path, if (path == SignInPaths.SIGN_OUT) emptyMap<String, Any>() else mapOf("code" to "123456"), cookie)
            assertThat(db.connections).`as`("$path $cookie").isPositive()
        }
        db.reset()
        harness.getSession("$session=$signed")
        assertThat(db.connections).isPositive()
    }

    @Test
    fun `cookies are host-only, under the Secure prefix even over http, and the session lives a day`() {
        val first = harness.post(SignInPaths.SIGN_IN, mapOf("email" to owner.email, "password" to owner.password), origin = site)
        val second = harness.post(SignInPaths.VERIFY_TOTP, mapOf("code" to harness.freshCode(owner)), cookie = cookieHeader(first), origin = site)
        assertThat(second.status).isEqualTo(200)
        val all = first.setCookies + second.setCookies
        assertThat(all.map { it.substringBefore('=') })
            .containsExactly(session, "__Secure-better-auth.session_data", twoFactor, session, twoFactor)
        for (cookie in all) {
            assertThat(cookie).doesNotContainIgnoringCase("domain=").doesNotContainIgnoringCase("expires=")
            assertThat(cookie).endsWith("; Path=/; HttpOnly; Secure; SameSite=Lax")
        }
        assertThat(second.setCookies[0]).contains("; Max-Age=86400; ")
    }

    @Test
    fun `is BETTER_AUTH_URL's origin alone, and a refused sign-in sets no cookie`() {
        val credentials = mapOf("email" to owner.email, "password" to owner.password)
        for (origin in listOf("https://www.owner.example", "https://example.com", "http://owner.example", "https://owner.example/", "null")) {
            val answer = harness.post(SignInPaths.SIGN_IN, credentials, origin = origin)
            assertThat(answer.status).`as`(origin).isEqualTo(403)
            assertThat(answer.setCookies).`as`(origin).isEmpty()
        }
        assertThat(key(harness.post(SignInPaths.SIGN_IN, credentials, origin = null))).isEqualTo("403 MISSING_OR_NULL_ORIGIN")
        assertThat(harness.post(SignInPaths.SIGN_IN, credentials, origin = site).status).isEqualTo(200)
    }

    @Test
    fun `H17 a sign-out whose delete fails answers 503, and the session stays`() {
        val token = harness.fixtures.session(owner.id)
        val cookie = "$session=${harness.fixtures.signer.sign(token)}"
        harness.jdbc.sql(
            """create function refuse_session_delete() returns trigger language plpgsql as 'begin raise exception ''no deletes''; end'""",
        ).update()
        harness.jdbc.sql("""create trigger refuse_session_delete before delete on "session" for each row execute function refuse_session_delete()""").update()
        try {
            val answer = post(SignInPaths.SIGN_OUT, emptyMap<String, Any>(), cookie)
            assertThat(answer.text).isEqualTo("""{"message":"Sign-out failed. Try again.","code":"SIGN_OUT_FAILED"}""")
            assertThat(answer.status).isEqualTo(503)
            assertThat(answer.setCookies).isEmpty()
        } finally {
            harness.jdbc.sql("""drop trigger refuse_session_delete on "session"""").update()
        }
        db.failing = true
        try {
            assertThat(key(post(SignInPaths.SIGN_OUT, emptyMap<String, Any>(), cookie))).isEqualTo("503 SIGN_OUT_FAILED")
        } finally {
            db.failing = false
        }
        val still = harness.getSession(cookie)
        assertThat((((still.json() as JsonObject)["session"] as JsonObject)["userId"] as com.gahyki.theweb.json.JsonString).value).isEqualTo(owner.id)
        assertThat(post(SignInPaths.SIGN_OUT, emptyMap<String, Any>(), cookie).status).isEqualTo(200)
        assertThat(harness.getSession(cookie).text).isEqualTo("null")
    }

    private fun <T> refusingLimitWrites(check: String, work: () -> T): T {
        harness.jdbc.sql("""alter table "rateLimit" add constraint "test_fail_limit" check ($check) not valid""").update()
        try {
            return work()
        } finally {
            harness.jdbc.sql("""alter table "rateLimit" drop constraint "test_fail_limit"""").update()
        }
    }

    @Test
    fun `a database failure at the sign-in budget or a per-IP limit answers Express's 500, as those ran before Better Auth's router`() {
        val credentials = mapOf("email" to owner.email, "password" to owner.password)
        val cookie = "$session=${harness.fixtures.signer.sign(harness.fixtures.session(owner.id))}"
        val pending = harness.passwordStep(owner)
        // Every row refused, so the sign-in budget fails; then only the per-IP rows, so each per-IP limit fails.
        for (check in listOf("false", """"key" like 'global|%'""")) {
            LogCapture().use { logs ->
                val answers = refusingLimitWrites(check) {
                    listOf(
                        post(SignInPaths.SIGN_IN, credentials, null),
                        harness.getSession(cookie),
                        post(SignInPaths.VERIFY_TOTP, mapOf("code" to "123456"), pending),
                    )
                }
                for (answer in answers) {
                    assertThat(answer.status to answer.text).`as`(check).isEqualTo(500 to """{"error":"Internal server error."}""")
                    assertThat(answer.header("content-type")).isEqualTo("application/json;charset=utf-8")
                    assertThat(answer.setCookies).isEmpty()
                }
                assertThat(logs.lines.filter { it.startsWith("Unhandled API error.") }).`as`(check).hasSize(3)
                    .allMatch { "violates check constraint \"test_fail_limit\"" in it }
            }
        }
        assertThat(post(SignInPaths.SIGN_IN, credentials, null).status).isEqualTo(200)
        assertThat(harness.getSession(cookie).status).isEqualTo(200)
        assertThat(key(post(SignInPaths.VERIFY_TOTP, mapOf("code" to harness.freshCode(owner)), pending))).isEqualTo("200 null")
    }

    @Test
    fun `H18 no answer carries the session token`() {
        val (_, second, cookie) = harness.signIn(owner)
        val token = AuthHarness.tokenOf(cookie)
        for (answer: Answer in listOf(second, harness.getSession(cookie))) {
            assertThat((answer.json() as JsonObject).fields.keys).doesNotContain("token")
            assertThat(((answer.json() as JsonObject)["session"] as? JsonObject)?.fields?.keys ?: emptySet()).doesNotContain("token")
            assertThat(answer.text).doesNotContain(token)
        }
    }

    @Test
    fun `get-session and sign-out are limited per client, 100 in 10 seconds`() {
        val token = harness.fixtures.session(owner.id)
        val cookie = "$session=${harness.fixtures.signer.sign(token)}"
        assertThat((1..100).map { harness.getSession(cookie, ip = "203.0.113.50").status }).containsOnly(200)
        val limited = harness.getSession(cookie, ip = "203.0.113.50")
        assertThat(limited.status).isEqualTo(429)
        assertThat(limited.header("x-retry-after")).isEqualTo("10")
        // The first sign-out ends the session; the signature still checks out, so each later one reaches the limit too.
        val out = { harness.post(SignInPaths.SIGN_OUT, cookie = cookie, ip = "203.0.113.51", origin = site) }
        assertThat((1..100).map { out().status }).containsOnly(200)
        val refused = out()
        assertThat(refused.status).isEqualTo(429)
        assertThat(refused.text).isEqualTo("""{"message":"Too many requests. Please try again later."}""")
        assertThat(refused.header("x-retry-after")).isEqualTo("10")
    }
}
