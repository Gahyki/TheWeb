package com.gahyki.theweb.auth

import com.gahyki.theweb.auth.AuthHarness.Companion.SESSION
import com.gahyki.theweb.auth.AuthHarness.Companion.TWO_FACTOR
import com.gahyki.theweb.auth.AuthHarness.Companion.code
import com.gahyki.theweb.auth.AuthHarness.Companion.cookieHeader
import com.gahyki.theweb.auth.AuthHarness.Companion.cookiesOf
import com.gahyki.theweb.auth.AuthHarness.Companion.key
import com.gahyki.theweb.auth.AuthHarness.Companion.tokenOf
import com.gahyki.theweb.json.JsonObject
import com.gahyki.theweb.support.Answer
import com.gahyki.theweb.support.TestEnv
import com.gahyki.theweb.support.TotpHelper
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestInstance
import java.sql.Timestamp
import java.time.Duration

@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class SignInFlowTest {
    private val harness = AuthHarness(configs = listOf(WithOpenAuthBudgets::class.java, WithCountingHash::class.java))
    private val owner = harness.fixtures.owner()
    private val hasher = harness.app.bean<CountingPasswordHash>()

    @AfterAll
    fun stop() = harness.close()

    private fun credentials(password: String = owner.password, email: String = owner.email) = mapOf("email" to email, "password" to password)

    private fun sessions(userId: String = owner.id): List<Map<String, Any?>> =
        harness.jdbc.sql("""select * from "session" where "userId" = ? order by "createdAt"""").param(userId).query().listOfRows()

    @Test
    fun `the password alone makes a pending sign-in, never a session`() {
        val before = sessions().size
        val first = harness.post(SignInPaths.SIGN_IN, credentials())
        assertThat(first.status).isEqualTo(200)
        assertThat(first.text).isEqualTo("""{"twoFactorRedirect":true,"twoFactorMethods":["totp"]}""")
        assertThat(first.header("content-type")).isEqualTo("application/json")
        assertThat(first.header("cache-control")).isEqualTo("no-store")
        val identifier = cookiesOf(first)[TWO_FACTOR]!!.let { java.net.URLDecoder.decode(it, Charsets.UTF_8) }.substringBeforeLast('.')
        assertThat(identifier).matches("2fa-[A-Za-z0-9_-]{20}")
        assertThat(first.setCookies).containsExactly(
            "$SESSION=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax",
            "better-auth.session_data=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax",
            "$TWO_FACTOR=${harness.fixtures.signer.sign(identifier)}; Max-Age=600; Path=/; HttpOnly; SameSite=Lax",
        )
        val rows = harness.jdbc.sql("""select "identifier", "value", "expiresAt", "createdAt" from "verification" where "identifier" in (?, ?)""")
            .params(identifier, "2fa-attempts-$identifier").query().listOfRows().associateBy { it["identifier"] }
        assertThat(rows[identifier]!!["value"]).isEqualTo(owner.id)
        assertThat(rows["2fa-attempts-$identifier"]!!["value"]).isEqualTo("0")
        for (row in rows.values) {
            val lifetime = Duration.between((row["createdAt"] as Timestamp).toInstant(), (row["expiresAt"] as Timestamp).toInstant())
            assertThat(lifetime).isEqualTo(Duration.ofSeconds(600))
        }
        assertThat(sessions()).hasSize(before)
    }

    @Test
    fun `password and TOTP sign in, with the session marked and no token in the body`() {
        val ip = harness.nextIp()
        val (_, second, cookie) = harness.signIn(owner, ip = ip)
        assertThat(second.status).isEqualTo(200)
        val user = (second.json() as JsonObject)["user"] as JsonObject
        assertThat((second.json() as JsonObject).fields.keys).containsExactly("user")
        assertThat(user.fields.keys).containsExactly("name", "email", "emailVerified", "image", "createdAt", "updatedAt", "twoFactorEnabled", "role", "id")
        assertThat(second.text).contains(""""emailVerified":false,"image":null,"createdAt":""")
        assertThat(second.text).doesNotContain("token")
        val token = tokenOf(cookie)
        assertThat(second.setCookies).containsExactly(
            "$SESSION=${harness.fixtures.signer.sign(token)}; Max-Age=86400; Path=/; HttpOnly; SameSite=Lax",
            "$TWO_FACTOR=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax",
        )
        val row = harness.jdbc.sql("""select * from "session" where "token" = ?""").param(token).query().singleRow()
        assertThat(row["twoFactorVerified"]).isEqualTo(true)
        assertThat(row["ipAddress"]).isEqualTo(ip)
        assertThat(row["userAgent"] as String).startsWith("Java-http-client/")
        val lifetime = Duration.between((row["createdAt"] as Timestamp).toInstant(), (row["expiresAt"] as Timestamp).toInstant())
        assertThat(lifetime).isEqualTo(Duration.ofDays(1))
        assertThat(harness.me(cookie).text).isEqualTo("""{"email":"owner@example.com","role":"owner"}""")
    }

    @Test
    fun `password and a backup code sign in, and each code works once`() {
        val person = harness.fixtures.person("backup-once@example.com")
        val code = person.backupCodes[3]
        val first = harness.signIn(person, SignInPaths.VERIFY_BACKUP_CODE, code)
        assertThat(first.second.status).isEqualTo(200)
        assertThat(harness.me(first.cookie).status).isEqualTo(200)
        val left = harness.fixtures.box.decrypt(harness.twoFactorRow(person.id)["backupCodes"] as String)
        assertThat(left).isEqualTo(com.gahyki.theweb.json.JsonWriter.write(person.backupCodes - code))
        val reused = harness.signIn(person, SignInPaths.VERIFY_BACKUP_CODE, code)
        assertThat(key(reused.second)).isEqualTo("401 INVALID_BACKUP_CODE")
        assertThat(cookiesOf(reused.second)).doesNotContainKey(SESSION)
    }

    @Test
    fun `a wrong code gives no session`() {
        val person = harness.fixtures.person("wrong-code@example.com")
        val (_, second, _) = harness.signIn(person, code = harness.wrongCode(person))
        assertThat(key(second)).isEqualTo("401 INVALID_CODE")
        assertThat(cookiesOf(second)).doesNotContainKey(SESSION)
        assertThat(sessions(person.id)).isEmpty()
    }

    @Test
    fun `H1 extra keys are refused on every sign-in body and change nothing`() {
        val count = { harness.jdbc.sql("""select count(*) from "verification"""").query(Int::class.java).single() }
        for (extra in listOf("rememberMe" to false, "rememberMe" to true, "callbackURL" to "/sandbox")) {
            val before = count()
            val answer = harness.post(SignInPaths.SIGN_IN, credentials() + extra)
            assertThat(answer.text).`as`(extra.first).isEqualTo("""{"message":"[body] Unrecognized key","code":"VALIDATION_ERROR"}""")
            assertThat(answer.status).isEqualTo(400)
            assertThat(answer.header("location")).isNull()
            assertThat(answer.setCookies).isEmpty()
            assertThat(count()).isEqualTo(before)
        }
        val person = harness.fixtures.person("extra-keys@example.com")
        for ((path, extra) in listOf(
            SignInPaths.VERIFY_TOTP to ("trustDevice" to true),
            SignInPaths.VERIFY_TOTP to ("trustDevice" to false),
            SignInPaths.VERIFY_BACKUP_CODE to ("trustDevice" to true),
            SignInPaths.VERIFY_BACKUP_CODE to ("disableSession" to true),
        )) {
            val step = harness.passwordStep(person)
            val code = if (path == SignInPaths.VERIFY_TOTP) harness.freshCode(person) else person.backupCodes[0]
            val answer = harness.post(path, mapOf("code" to code) + extra, cookie = step)
            assertThat(key(answer)).`as`("$path ${extra.first}").isEqualTo("400 VALIDATION_ERROR")
            assertThat(answer.setCookies).isEmpty()
        }
        assertThat(sessions(person.id)).isEmpty()
        assertThat(harness.twoFactorRow(person.id)["failedVerificationCount"]).isEqualTo(0)
    }

    @Test
    fun `bodies are JSON only and capped at 10240 bytes`() {
        assertThat(harness.post(SignInPaths.SIGN_IN, credentials("x".repeat(11_000))).status).isEqualTo(413)
        val form = harness.send(
            "POST",
            SignInPaths.BASE + SignInPaths.SIGN_IN,
            "email=owner%40example.com&password=x",
            mapOf("Content-Type" to "application/x-www-form-urlencoded", "Origin" to TestEnv.ORIGIN),
        )
        assertThat(form.status).isEqualTo(415)
        assertThat(form.text).isEqualTo("""{"error":"Content-Type must be application/json."}""")
    }

    @Test
    fun `a password over 128 characters is too long, which the sign-in form shows as a wrong password`() {
        val long = harness.post(SignInPaths.SIGN_IN, credentials("x".repeat(129)))
        assertThat(long.text).isEqualTo("""{"message":"Password too long","code":"PASSWORD_TOO_LONG"}""")
        assertThat(long.status).isEqualTo(400)
        assertThat(harness.post(SignInPaths.SIGN_IN, credentials("x".repeat(128))).let(::key)).isEqualTo("401 INVALID_EMAIL_OR_PASSWORD")
    }

    @Test
    fun `an email zod refuses is INVALID_EMAIL, checked as sent`() {
        for (email in listOf(" owner@example.com", "owner@example", "not an email", "josé@example.com", "a!b@example.com")) {
            val answer = harness.post(SignInPaths.SIGN_IN, credentials(email = email))
            assertThat(answer.text).`as`(email).isEqualTo("""{"message":"Invalid email","code":"INVALID_EMAIL"}""")
        }
        // Lowercased for the look-up, as Better Auth does.
        assertThat(harness.post(SignInPaths.SIGN_IN, credentials(email = "Owner@Example.COM")).status).isEqualTo(200)
    }

    @Test
    fun `H6 an account whose email zod accepts but the new-email rule refuses still signs in`() {
        for (email in listOf("edge@exa-.example.com", "long@${"a".repeat(70)}.example.com", "x@${"b".repeat(64)}.com")) {
            assertThat(com.gahyki.theweb.validation.Email.isNewEmail(email)).`as`(email).isFalse()
            val person = harness.fixtures.person(email)
            val (first, second, cookie) = harness.signIn(person)
            assertThat(first.status).`as`(email).isEqualTo(200)
            assertThat(second.status).`as`(email).isEqualTo(200)
            assertThat(harness.me(cookie).status).isEqualTo(200)
        }
    }

    @Test
    fun `H11 an unknown email still checks a password, once, and answers like a wrong password`() {
        // Every sign-in runs one scrypt check through verify: the account's, or the dummy's.
        fun oneCheck(dummies: Int, send: () -> Answer): Answer {
            val dummiesBefore = hasher.dummies.get()
            val verifiesBefore = hasher.verifies.get()
            val answer = send()
            assertThat(hasher.dummies.get()).isEqualTo(dummiesBefore + dummies)
            assertThat(hasher.verifies.get()).isEqualTo(verifiesBefore + 1)
            return answer
        }
        val unknown = oneCheck(1) { harness.post(SignInPaths.SIGN_IN, credentials(email = "nobody@example.com")) }
        assertThat(unknown.text).isEqualTo("""{"message":"Invalid email or password","code":"INVALID_EMAIL_OR_PASSWORD"}""")
        val wrong = oneCheck(0) { harness.post(SignInPaths.SIGN_IN, credentials("not the password at all")) }
        assertThat(key(wrong)).isEqualTo(key(unknown))
        assertThat(wrong.text).isEqualTo(unknown.text)
        // An account with no credential row is an unknown email too.
        val bare = harness.fixtures.person("no-credential@example.com")
        harness.jdbc.sql("""delete from "account" where "userId" = ?""").param(bare.id).update()
        assertThat(key(oneCheck(1) { harness.post(SignInPaths.SIGN_IN, credentials(bare.password, bare.email)) })).isEqualTo("401 INVALID_EMAIL_OR_PASSWORD")
    }

    @Test
    fun `a cross-site sign-out with the session cookie is refused and the session stays`() {
        val (_, _, cookie) = harness.signIn(owner)
        val answer = harness.post(SignInPaths.SIGN_OUT, cookie = cookie, origin = "https://evil.example")
        assertThat(key(answer)).isEqualTo("403 INVALID_ORIGIN")
        assertThat(harness.me(cookie).status).isEqualTo(200)
    }

    @Test
    fun `H16 a session ends 24 hours after sign-in, however it is used, and code checks ignore it`() {
        val (_, second, cookie) = harness.signIn(owner)
        assertThat(second.setCookies.first()).contains("Max-Age=86400")
        val token = tokenOf(cookie)
        val expiresAt = { (harness.jdbc.sql("""select "expiresAt" from "session" where "token" = ?""").param(token).query(Timestamp::class.java).single()).toInstant() }
        val end = expiresAt()
        harness.clock.set(end)
        val session = harness.getSession(cookie)
        assertThat(((session.json() as JsonObject)["session"] as JsonObject).fields.keys)
            .containsExactly("expiresAt", "createdAt", "updatedAt", "ipAddress", "userAgent", "userId", "twoFactorVerified", "id")
        assertThat(((session.json() as JsonObject)["user"] as JsonObject).fields.keys)
            .containsExactly("name", "email", "emailVerified", "image", "createdAt", "updatedAt", "twoFactorEnabled", "role", "id")
        assertThat(session.setCookies).isEmpty()
        assertThat(session.header("pragma")).isEqualTo("no-cache")
        // A code check with only the live session: there is no pending sign-in to finish.
        val code = harness.post(SignInPaths.VERIFY_TOTP, mapOf("code" to TotpHelper.code(owner.totpSecret, end)), cookie = cookie)
        assertThat(code.text).isEqualTo("""{"message":"Invalid two factor cookie","code":"INVALID_TWO_FACTOR_COOKIE"}""")
        assertThat(code.setCookies).isEmpty()
        assertThat(expiresAt()).isEqualTo(end)
        assertThat(harness.me(cookie).status).isEqualTo(200)
        harness.clock.advance(Duration.ofMillis(1))
        assertThat(harness.me(cookie).status).isEqualTo(401)
        val gone = harness.getSession(cookie)
        assertThat(gone.text).isEqualTo("null")
        assertThat(gone.header("pragma")).isEqualTo("no-cache")
        assertThat(gone.setCookies).containsExactly(
            "$SESSION=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax",
            "better-auth.session_data=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax",
            "better-auth.dont_remember=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax",
        )
        assertThat(harness.jdbc.sql("""select count(*) from "session" where "token" = ?""").param(token).query(Int::class.java).single()).isZero()
    }

    @Test
    fun `sign-out ends the session and clears the cookies`() {
        val (_, _, cookie) = harness.signIn(owner)
        val out = harness.post(SignInPaths.SIGN_OUT, cookie = cookie)
        assertThat(out.text).isEqualTo("""{"success":true}""")
        assertThat(out.setCookies).containsExactly(
            "$SESSION=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax",
            "better-auth.session_data=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax",
            "better-auth.dont_remember=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax",
        )
        assertThat(harness.me(cookie).status).isEqualTo(401)
        // The sandbox page signs out with an empty JSON object; a request with no body at all works too.
        val again = harness.app.raw().request(
            "POST",
            SignInPaths.BASE + SignInPaths.SIGN_OUT,
            listOf("Host: 127.0.0.1", "Origin: ${TestEnv.ORIGIN}", "Cookie: $cookie"),
        )
        assertThat(again.text).isEqualTo("""{"success":true}""")
    }

    @Test
    fun `a session cookie sent with odd spellings still signs out`() {
        val shapes = listOf<(String, String) -> String>(
            { name, value -> "$name=$value; $name=" },
            { name, value -> "$name=\"${value}Q" },
            { name, value -> "theme=dark; $name=$value" },
            { name, value -> "theme=dark;$name=$value" },
            { name, value -> "$name =$value" },
        )
        for ((index, shape) in shapes.withIndex()) {
            val (_, second, cookie) = harness.signIn(owner)
            val value = cookiesOf(second)[SESSION]!!
            val sent = shape(SESSION, value)
            assertThat(harness.me(sent).status).`as`("shape $index").isEqualTo(200)
            assertThat(harness.post(SignInPaths.SIGN_OUT, cookie = sent).status).isEqualTo(200)
            assertThat(harness.me(cookie).status).`as`("shape $index").isEqualTo(401)
        }
    }

    @Test
    fun `get-session returns the session and its user`() {
        val (_, _, cookie) = harness.signIn(owner)
        val body = harness.getSession(cookie).json() as JsonObject
        assertThat(((body["user"] as JsonObject)["email"] as com.gahyki.theweb.json.JsonString).value).isEqualTo(TestEnv.OWNER_EMAIL)
        assertThat(harness.getSession(null).text).isEqualTo("null")
    }

    @Test
    fun `without the cookie, get-session, sign-out and the code checks answer as today's Express shortcut did, else as Better Auth`() {
        val express = "application/json;charset=utf-8"
        for (cookie in listOf(null, "theme=dark", "$TWO_FACTOR=x")) {
            val none = harness.getSession(cookie)
            assertThat(none.text).isEqualTo("null")
            assertThat(none.header("content-type")).`as`("$cookie").isEqualTo(express)
            assertThat(none.header("pragma")).isNull()
            val out = harness.post(SignInPaths.SIGN_OUT, cookie = cookie)
            assertThat(out.text).isEqualTo("""{"success":true}""")
            assertThat(out.header("content-type")).isEqualTo(express)
            assertThat(out.setCookies).isEmpty()
        }
        for (path in listOf(SignInPaths.VERIFY_TOTP, SignInPaths.VERIFY_BACKUP_CODE)) {
            val code = if (path == SignInPaths.VERIFY_TOTP) "123456" else "abcde-fghij"
            assertThat(harness.post(path, mapOf("code" to code), cookie = "theme=dark").header("content-type")).isEqualTo(express)
            for (cookie in listOf("$TWO_FACTOR=x", "$SESSION=x")) {
                val answer = harness.post(path, mapOf("code" to code), cookie = cookie)
                assertThat(key(answer)).isEqualTo("401 INVALID_TWO_FACTOR_COOKIE")
                assertThat(answer.header("content-type")).`as`("$path $cookie").isEqualTo("application/json")
            }
        }
        // A session cookie this server didn't sign reaches Better Auth today, which sets Pragma and clears the cookies on sign-out.
        val unsigned = harness.getSession("$SESSION=x")
        assertThat(unsigned.text).isEqualTo("null")
        assertThat(unsigned.header("content-type")).isEqualTo("application/json")
        assertThat(unsigned.header("pragma")).isEqualTo("no-cache")
        assertThat(unsigned.setCookies).isEmpty()
        val out = harness.post(SignInPaths.SIGN_OUT, cookie = "$SESSION=x")
        assertThat(out.header("content-type")).isEqualTo("application/json")
        assertThat(out.setCookies).hasSize(3)
    }

    @Test
    fun `a get-session whose look-up fails answers Better Auth's 500`() {
        val (_, _, cookie) = harness.signIn(owner)
        harness.jdbc.sql("""alter table "session" rename to "session_away"""").update()
        try {
            com.gahyki.theweb.support.LogCapture().use { logs ->
                val answer = harness.getSession(cookie)
                assertThat(answer.text).isEqualTo("""{"message":"Failed to get session","code":"FAILED_TO_GET_SESSION"}""")
                assertThat(answer.status).isEqualTo(500)
                assertThat(answer.header("content-type")).isEqualTo("application/json")
                assertThat(answer.header("pragma")).isEqualTo("no-cache")
                assertThat(logs.contains("Unhandled API error.")).isTrue()
            }
        } finally {
            harness.jdbc.sql("""alter table "session_away" rename to "session"""").update()
        }
        assertThat(harness.getSession(cookie).status).isEqualTo(200)
    }

    @Test
    fun `H1 a sign-out body with any key is refused and the session stays`() {
        val (_, _, cookie) = harness.signIn(owner)
        val answer = harness.post(SignInPaths.SIGN_OUT, mapOf("callbackURL" to "/"), cookie = cookie)
        assertThat(answer.text).isEqualTo("""{"message":"[body] Unrecognized key","code":"VALIDATION_ERROR"}""")
        assertThat(answer.status).isEqualTo(400)
        assertThat(answer.setCookies).isEmpty()
        assertThat(harness.me(cookie).status).isEqualTo(200)
    }

    @Test
    fun `ending every session of an account signs every cookie out`() {
        val one = harness.signIn(owner).cookie
        val two = harness.signIn(owner).cookie
        harness.jdbc.sql("""delete from "session" where "userId" = ?""").param(owner.id).update()
        assertThat(harness.me(one).status).isEqualTo(401)
        assertThat(harness.me(two).status).isEqualTo(401)
    }

    @Test
    fun `password guesses from one IP are limited after three`() {
        val statuses = (1..4).map { harness.post(SignInPaths.SIGN_IN, credentials("wrong password guess"), ip = "203.0.113.7") }
        assertThat(statuses.map { it.status }).containsExactly(401, 401, 401, 429)
        assertThat(statuses.last().text).isEqualTo("""{"message":"Too many requests. Please try again later."}""")
        assertThat(statuses.last().header("x-retry-after")).isEqualTo("10")
    }

    @Test
    fun `an account whose role doesn't fit its email is refused even with a session`() {
        // An owner role on an email other than AUTH_OWNER_EMAIL is no role here.
        harness.jdbc.sql("""drop index if exists "user_one_owner_idx"""").update()
        val guest = harness.fixtures.person("guest@example.com", role = "owner")
        val (_, second, cookie) = harness.signIn(guest)
        assertThat(second.status).isEqualTo(200)
        assertThat(harness.me(cookie).text).isEqualTo("""{"error":"This account is not allowed here.","code":"not_allowed"}""")
    }

    @Test
    fun `H16 an account with two-factor off gets a pending sign-in, and its codes are refused`() {
        val off = harness.fixtures.person("two-factor-off@example.com", twoFactorEnabled = false)
        val first = harness.post(SignInPaths.SIGN_IN, credentials(off.password, off.email))
        assertThat(first.text).isEqualTo("""{"twoFactorRedirect":true,"twoFactorMethods":["totp"]}""")
        assertThat(cookiesOf(first)).containsOnlyKeys(TWO_FACTOR)
        val totp = harness.post(SignInPaths.VERIFY_TOTP, mapOf("code" to harness.freshCode(off)), cookie = cookieHeader(first))
        assertThat(totp.text).isEqualTo("""{"message":"TOTP not enabled","code":"TOTP_NOT_ENABLED"}""")
        val backup = harness.post(SignInPaths.VERIFY_BACKUP_CODE, mapOf("code" to off.backupCodes[0]), cookie = cookieHeader(first))
        assertThat(backup.text).isEqualTo("""{"message":"Backup codes aren't enabled","code":"BACKUP_CODES_NOT_ENABLED"}""")
        assertThat(sessions(off.id)).isEmpty()
        // No verified twoFactor row: no TOTP to offer.
        val unset = harness.fixtures.person("not-enrolled@example.com", twoFactorEnabled = false)
        harness.jdbc.sql("""update "twoFactor" set "verified" = false where "userId" = ?""").param(unset.id).update()
        val pending = harness.post(SignInPaths.SIGN_IN, credentials(unset.password, unset.email))
        assertThat(pending.text).isEqualTo("""{"twoFactorRedirect":true,"twoFactorMethods":[]}""")
        assertThat(key(harness.post(SignInPaths.VERIFY_TOTP, mapOf("code" to harness.freshCode(unset)), cookie = cookieHeader(pending))))
            .isEqualTo("400 TOTP_NOT_ENABLED")
    }

    @Test
    fun `a right password ends the session its request carried, whose cookie the answer clears`() {
        val (_, _, old) = harness.signIn(owner)
        val wrong = harness.post(SignInPaths.SIGN_IN, credentials("not the password"), cookie = old)
        assertThat(key(wrong)).isEqualTo("401 INVALID_EMAIL_OR_PASSWORD")
        assertThat(harness.me(old).status).isEqualTo(200)
        val first = harness.post(SignInPaths.SIGN_IN, credentials(), cookie = old)
        assertThat(first.status).isEqualTo(200)
        assertThat(first.setCookies.first()).isEqualTo("$SESSION=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax")
        assertThat(harness.me(old).status).isEqualTo(401)
        // Code checks ignore session cookies: the one a client might still send ends nothing more.
        val (_, _, other) = harness.signIn(owner)
        val second = harness.post(SignInPaths.VERIFY_TOTP, mapOf("code" to harness.freshCode(owner)), cookie = "$other; ${cookieHeader(first)}")
        assertThat(second.status).isEqualTo(200)
        assertThat(harness.me(other).status).isEqualTo(200)
        assertThat(harness.me(cookieHeader(second)).status).isEqualTo(200)
    }

    @Test
    fun `H26 an 8000-character user agent is taken and stored at 256 characters`() {
        val person = harness.fixtures.person("long-agent@example.com")
        val agent = "a".repeat(8000)
        val step = harness.post(SignInPaths.SIGN_IN, credentials(person.password, person.email), userAgent = agent)
        val answer = harness.post(SignInPaths.VERIFY_TOTP, mapOf("code" to harness.freshCode(person)), cookie = cookieHeader(step), userAgent = agent)
        assertThat(answer.status).isEqualTo(200)
        assertThat(sessions(person.id).single()["userAgent"]).isEqualTo("a".repeat(256))
    }

    @Test
    fun `H20 a forwarded address that isn't one leaves the session without an IP`() {
        val person = harness.fixtures.person("junk-ip@example.com")
        val (_, second, _) = harness.signIn(person, ip = "x".repeat(100))
        assertThat(second.status).isEqualTo(200)
        assertThat(sessions(person.id).single()["ipAddress"]).isEqualTo("")
        val v6 = harness.fixtures.person("v6@example.com")
        harness.signIn(v6, ip = "2001:DB8:1:2::7")
        // As Better Auth stores it: expanded, lowercase, by its /64.
        assertThat(sessions(v6.id).single()["ipAddress"]).isEqualTo("2001:0db8:0001:0002:0000:0000:0000:0000")
    }

    @Test
    fun `a code check without its pending sign-in's cookie is the step that ended`() {
        val answer = harness.post(SignInPaths.VERIFY_TOTP, mapOf("code" to "123456"))
        assertThat(answer.status).isEqualTo(401)
        assertThat(code(answer)).isEqualTo("INVALID_TWO_FACTOR_COOKIE")
        assertThat(answer.text).isEqualTo("""{"message":"Invalid two factor cookie","code":"INVALID_TWO_FACTOR_COOKIE"}""")
    }
}
