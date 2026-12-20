package com.gahyki.theweb.gate

import com.gahyki.theweb.crypto.CookieSigner
import com.gahyki.theweb.json.JsonWriter
import com.gahyki.theweb.support.LogCapture
import com.gahyki.theweb.support.TestApp
import com.gahyki.theweb.support.TestDatabase
import com.gahyki.theweb.support.TestEnv
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestInstance

/** The /api/me part of the TypeScript backend's account check tests. */
@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class MeTest {
    private val database = TestDatabase.fresh().also(Accounts::anyRole)
    private val app = TestApp.start(Accounts.env(database))
    private val accounts = Accounts(database, app)

    @AfterAll
    fun stop() {
        app.close()
        database.close()
    }

    private fun me(cookie: String? = null) = app.client().get("/api/me", if (cookie == null) emptyMap() else mapOf("Cookie" to cookie))

    private val sandboxMenu = """[{"href":"/sandbox","label":"Sandbox","description":"A starter page for experiments."}]"""

    @Test
    fun `refuses unless the role fits the email, then unless the sign-in passed a code`() {
        val owner = TestEnv.OWNER_EMAIL
        val other = "someone@example.com"
        val member = "member@example.com"
        val premium = "premium@example.com"
        val cases = listOf(
            Accounts.Case("owner", owner) to """{"email":"$owner","role":"owner","firstName":null,"lastName":null,"menu":$sandboxMenu}""",
            Accounts.Case("member", member) to """{"email":"$member","role":"member","firstName":null,"lastName":null,"menu":$sandboxMenu}""",
            Accounts.Case("premium", premium) to """{"email":"$premium","role":"premium","firstName":null,"lastName":null,"menu":$sandboxMenu}""",
            Accounts.Case("owner", other) to "not_allowed",
            Accounts.Case("member", owner) to "not_allowed",
            Accounts.Case("premium", owner) to "not_allowed",
            Accounts.Case("Premium", premium) to "not_allowed",
            Accounts.Case("admin", other) to "not_allowed",
            Accounts.Case("Owner", owner) to "not_allowed",
            // Postgres stores text, so the TypeScript test's array role becomes its JSON text here.
            Accounts.Case("[\"owner\"]", owner) to "not_allowed",
            Accounts.Case(null, owner) to "not_allowed",
            Accounts.Case(null, other) to "not_allowed",
            // The role is checked first, so an account that is never allowed hears so.
            Accounts.Case("admin", other, twoFactorEnabled = false, twoFactorVerified = false) to "not_allowed",
            Accounts.Case("member", owner, twoFactorVerified = false) to "not_allowed",
            Accounts.Case("owner", owner, twoFactorVerified = false) to "two_factor_required",
            Accounts.Case("owner", owner, twoFactorEnabled = false) to "two_factor_required",
            Accounts.Case("owner", owner, twoFactorEnabled = null) to "two_factor_required",
            Accounts.Case("member", member, twoFactorVerified = false) to "two_factor_required",
            Accounts.Case("member", member, twoFactorEnabled = false) to "two_factor_required",
            Accounts.Case("premium", premium, twoFactorVerified = false) to "two_factor_required",
            Accounts.Case("member", member, expired = true) to "signed_out",
        )
        LogCapture().use { logs ->
            for ((case, expected) in cases) {
                val answer = me(accounts.signedIn(case))
                if (expected.startsWith("{")) {
                    assertThat(answer.status).`as`("$case").isEqualTo(200)
                    assertThat(answer.text).`as`("$case").isEqualTo(expected)
                    assertThat(answer.header("content-type")).isEqualTo("application/json;charset=utf-8")
                    continue
                }
                assertThat(answer.status).`as`("$case").isEqualTo(if (expected == "signed_out") 401 else 403)
                assertThat(answer.text).`as`("$case").endsWith(""","code":"$expected"}""")
            }
            assertThat(logs.contains("Sign-in refused: account not allowed.")).isTrue()
        }
    }

    @Test
    fun `answers each refusal with today's body, no cookie and no-store`() {
        val bodies = mapOf(
            "signed_out" to """{"error":"Sign in to continue.","code":"signed_out"}""",
            "two_factor_required" to """{"error":"Two-factor sign-in is required.","code":"two_factor_required"}""",
            "not_allowed" to """{"error":"This account is not allowed here.","code":"not_allowed"}""",
        )
        val answers = mapOf(
            "signed_out" to me(),
            "two_factor_required" to me(accounts.signedIn(Accounts.Case("member", "tf@example.com", twoFactorVerified = false))),
            "not_allowed" to LogCapture().use { me(accounts.signedIn(Accounts.Case("admin", "admin@example.com"))) },
        )
        for ((code, answer) in answers) {
            assertThat(answer.text).`as`(code).isEqualTo(bodies[code])
            assertThat(answer.header("cache-control")).`as`(code).isEqualTo("no-store")
            assertThat(answer.setCookies).`as`(code).isEmpty()
        }
        val allowed = me(accounts.signedIn(Accounts.Case("member", "ok@example.com")))
        assertThat(allowed.status).isEqualTo(200)
        assertThat(allowed.setCookies).isEmpty()
        assertThat(allowed.header("cache-control")).isEqualTo("no-store")
        val head = app.client().head("/api/me", mapOf("Cookie" to accounts.signedIn(Accounts.Case("member", "ok@example.com"))))
        assertThat(head.status).isEqualTo(200)
        assertThat(head.body).isEmpty()
    }

    @Test
    fun `no session, a made-up one or one signed with another secret is 401, with no database call`() {
        val live = accounts.signedIn(Accounts.Case("owner", TestEnv.OWNER_EMAIL))
        assertThat(me(live).status).isEqualTo(200)
        val token = live.substringAfter('=').substringBefore('.')
        val forged = "better-auth.session_token=${CookieSigner("another secret of the same kind, made up!").sign(token)}"
        for (cookie in listOf(null, "theme=dark", "better-auth.session_token=$token", forged)) {
            app.database.reset()
            val answer = me(cookie)
            assertThat(answer.status).`as`("$cookie").isEqualTo(401)
            assertThat(answer.text).endsWith(""""code":"signed_out"}""")
            assertThat(app.database.connections).`as`("$cookie").isZero()
        }
        val noSuchSession = me("better-auth.session_token=${CookieSigner(TestEnv.SECRET).sign("no-such-token")}")
        assertThat(noSuchSession.status).isEqualTo(401)
    }

    @Test
    fun `the names come after the role and before the menu, each a string once set and null until then`() {
        val email = "named@example.com"
        val cookie = accounts.signedIn(Accounts.Case("member", email))
        fun set(first: String?, last: String?) {
            database.jdbc.sql("""update "user" set "firstName" = ?, "lastName" = ? where "email" = ?""").params(listOf(first, last, email)).update()
        }
        for ((first, last) in listOf("Ada" to "Lovelace", "Zo\u00eb \"Z\"" to null, null to "Only")) {
            set(first, last)
            val expected = "{\"email\":\"$email\",\"role\":\"member\",\"firstName\":${JsonWriter.write(first)},\"lastName\":${JsonWriter.write(last)},\"menu\":$sandboxMenu}"
            assertThat(me(cookie).text).`as`("$first $last").isEqualTo(expected)
        }
    }

    @Test
    fun `on a database without 0007_user_names, the gate still opens pages and api me alone is unavailable, logged by the account's id`() {
        TestDatabase.fresh(6).use { early ->
            SandboxBuild.create().use { build ->
                GateSetup.with(build.app, build.sandbox) { TestApp.start(Accounts.env(early), WithGateSetup::class.java) }.use { app ->
                    val email = "before-names@example.com"
                    val session = Accounts(early, app).signedIn(Accounts.Case("member", email))
                    val id = early.jdbc.sql("""select "id" from "user" where "email" = ?""").param(email).query(String::class.java).single()
                    LogCapture().use { logs ->
                        val answer = app.client().get("/api/me", mapOf("Cookie" to session))
                        assertThat(answer.status).isEqualTo(503)
                        assertThat(answer.text).isEqualTo("""{"error":"Sign-in is temporarily unavailable.","code":"unavailable"}""")
                        assertThat(get(app, "/", cookie(session)).text).isEqualTo(LANDING)
                        assertThat(get(app, "/sandbox", cookie(session)).text).isEqualTo(PAGE)
                        assertThat(logs.lines.filter { it.startsWith("Name read failed.") }).singleElement().matches { id in it && email !in it }
                    }
                }
            }
        }
    }

    @Test
    fun `is 503 without configuration, and 503 when the session can't be read`() {
        val cookie = "better-auth.session_token=${CookieSigner(TestEnv.SECRET).sign("token-1")}"
        TestApp.start().use { off ->
            val answer = off.client().get("/api/me", mapOf("Cookie" to cookie))
            assertThat(answer.status).isEqualTo(503)
            assertThat(answer.text).isEqualTo("""{"error":"Sign-in is not configured.","code":"not_configured"}""")
        }
        val live = accounts.signedIn(Accounts.Case("owner", TestEnv.OWNER_EMAIL))
        LogCapture().use { logs ->
            app.database.failing = true
            try {
                val answer = me(live)
                assertThat(answer.status).isEqualTo(503)
                assertThat(answer.text).isEqualTo("""{"error":"Sign-in is temporarily unavailable.","code":"unavailable"}""")
            } finally {
                app.database.failing = false
            }
            assertThat(logs.contains("Session check failed.")).isTrue()
        }
    }
}
