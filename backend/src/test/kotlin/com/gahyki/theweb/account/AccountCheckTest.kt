package com.gahyki.theweb.account

import com.gahyki.theweb.contract.AppContract
import com.gahyki.theweb.contract.AppPage
import com.gahyki.theweb.contract.Contracts
import com.gahyki.theweb.contract.MenuItem
import com.gahyki.theweb.contract.RegistrationContract
import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.crypto.CookieSigner
import com.gahyki.theweb.crypto.Totp
import com.gahyki.theweb.http.BodyKind
import com.gahyki.theweb.http.ErrorFamily
import com.gahyki.theweb.http.Guard
import com.gahyki.theweb.http.Reply
import com.gahyki.theweb.http.RouteSpec
import com.gahyki.theweb.json.JsonNumber
import com.gahyki.theweb.json.JsonObject
import com.gahyki.theweb.json.JsonString
import com.gahyki.theweb.json.obj
import com.gahyki.theweb.support.Fixtures
import com.gahyki.theweb.support.LogCapture
import com.gahyki.theweb.support.MutableClock
import com.gahyki.theweb.support.TestApp
import com.gahyki.theweb.support.TestDatabase
import com.gahyki.theweb.support.TestEnv
import com.gahyki.theweb.validation.ContactText
import com.gahyki.theweb.validation.Passwords
import com.gahyki.theweb.validation.Patterns
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestInstance
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import java.time.Duration

/** The account check as /api/me answers it, on a stub route. */
@TestConfiguration(proxyBeanMethods = false)
class CheckRoute {
    @Bean
    fun accountCheckRoute(check: AccountCheck) = RouteSpec("GET", "/api/stub/check", ErrorFamily.API, BodyKind.None, false, Guard.NONE) { call ->
        when (val result = check.check(call)) {
            is AccountResult.Allowed -> Reply.json(200, obj("email" to result.account.email, "role" to result.account.role.wire))
            is AccountResult.Refused -> result.reply()
        }
    }
}

@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class AccountCheckTest {
    private val database = TestDatabase.fresh().also {
        // Better Auth's memory adapter let the TypeScript tests store any role; here the constraint goes.
        it.jdbc.sql("""alter table "user" drop constraint "user_role_check"""").update()
        it.jdbc.sql("""alter table "user" alter column "role" drop not null""").update()
        it.jdbc.sql("""drop index "user_one_owner_idx"""").update()
    }
    private val app = TestApp.start(TestEnv.signIn(database), CheckRoute::class.java)
    private val fixtures = Fixtures(database.jdbc)

    @AfterAll
    fun stop() {
        app.close()
        database.close()
    }

    private data class Case(val role: String?, val email: String, val twoFactorEnabled: Boolean? = true, val twoFactorVerified: Boolean = true, val expired: Boolean = false)

    private var counter = 0

    private fun signedIn(case: Case): String {
        counter++
        val email = "$counter-${case.email}".takeIf { case.email != TestEnv.OWNER_EMAIL } ?: case.email
        if (case.email == TestEnv.OWNER_EMAIL) database.jdbc.sql("""delete from "user" where "email" = ?""").param(case.email).update()
        val person = fixtures.person(email, case.role, twoFactorEnabled = case.twoFactorEnabled)
        if (case.role == null) database.jdbc.sql("""update "user" set "role" = null where "id" = ?""").param(person.id).update()
        val clock = app.bean<MutableClock>()
        val token = fixtures.session(person.id, case.twoFactorVerified, clock.instant().minus(Duration.ofHours(1)), if (case.expired) Duration.ofMinutes(59) else Duration.ofDays(1))
        return fixtures.sessionCookie(token)
    }

    private fun check(cookie: String?) = app.client().get("/api/stub/check", if (cookie == null) emptyMap() else mapOf("Cookie" to cookie))

    private val owner = TestEnv.OWNER_EMAIL
    private val cases = listOf(
        Case("owner", owner) to "owner",
        Case("member", "member@example.com") to "member",
        Case("premium", "premium@example.com") to "premium",
        Case("owner", "someone@example.com") to "not_allowed",
        Case("member", owner) to "not_allowed",
        Case("premium", owner) to "not_allowed",
        Case("Premium", "premium@example.com") to "not_allowed",
        Case("admin", "someone@example.com") to "not_allowed",
        Case("Owner", owner) to "not_allowed",
        Case(null, owner) to "not_allowed",
        Case(null, "someone@example.com") to "not_allowed",
        Case("admin", "someone@example.com", twoFactorEnabled = false, twoFactorVerified = false) to "not_allowed",
        Case("member", owner, twoFactorVerified = false) to "not_allowed",
        Case("owner", owner, twoFactorVerified = false) to "two_factor_required",
        Case("owner", owner, twoFactorEnabled = false) to "two_factor_required",
        Case("owner", owner, twoFactorEnabled = null) to "two_factor_required",
        Case("member", "member@example.com", twoFactorVerified = false) to "two_factor_required",
        Case("member", "member@example.com", twoFactorEnabled = false) to "two_factor_required",
        Case("premium", "premium@example.com", twoFactorVerified = false) to "two_factor_required",
        Case("member", "member@example.com", expired = true) to "signed_out",
    )

    private fun tokenOf(cookie: String) = cookie.substringAfter('=').substringBefore('.')

    private fun sessionIdOf(cookie: String): String =
        database.jdbc.sql("""select "id" from "session" where "token" = ?""").param(tokenOf(cookie)).query(String::class.java).single()

    /** The result as /api/me words it: the role, or the refusal's code. */
    private fun outcome(result: AccountResult): String = when (result) {
        is AccountResult.Allowed -> result.account.role.wire
        is AccountResult.Refused -> result.code
    }

    @Test
    fun `refuses unless the role fits the email, then unless the sign-in passed a code`() {
        LogCapture().use { logs ->
            for ((case, expected) in cases) {
                val answer = check(signedIn(case))
                if (expected in Role.entries.map { it.wire }) {
                    assertThat(answer.status).`as`(case.toString()).isEqualTo(200)
                    assertThat(answer.json().toString()).contains(expected)
                } else {
                    assertThat(answer.status).`as`(case.toString()).isEqualTo(if (expected == "signed_out") 401 else 403)
                    assertThat(answer.text).`as`(case.toString()).contains("\"code\":\"$expected\"")
                }
            }
            assertThat(logs.lines.filter { it.startsWith("Sign-in refused: account not allowed.") }).hasSize(10)
        }
    }

    @Test
    fun `checkSession holds a session named by its id to the same rule`() {
        val check = app.bean<AccountCheck>()
        LogCapture().use { logs ->
            for ((case, expected) in cases) {
                val cookie = signedIn(case)
                assertThat(outcome(check.checkSession(sessionIdOf(cookie)))).`as`(case.toString()).isEqualTo(expected)
            }
            assertThat(logs.lines.filter { it.startsWith("Sign-in refused: account not allowed.") }).hasSize(10)
        }
        assertThat(check.checkSession("no-such-session")).isEqualTo(AccountResult.Refused.SIGNED_OUT)
    }

    @Test
    fun `checkSession carries the session's times and reads the account live, with email_verified true for every account it admits`() {
        val check = app.bean<AccountCheck>()
        val clock = app.bean<MutableClock>()
        val person = fixtures.person("live@example.com", "member")
        val createdAt = clock.instant().minus(Duration.ofHours(1))
        val token = fixtures.session(person.id, true, createdAt, Duration.ofDays(1))
        val sessionId = database.jdbc.sql("""select "id" from "session" where "token" = ?""").param(token).query(String::class.java).single()
        val account = (check.checkSession(sessionId) as AccountResult.Allowed).account
        assertThat(listOf(account.id, account.email, account.role, account.sessionId)).containsExactly(person.id, "live@example.com", Role.MEMBER, sessionId)
        assertThat(account.sessionCreatedAt).isEqualTo(createdAt.truncatedTo(java.time.temporal.ChronoUnit.MILLIS))
        assertThat(account.sessionExpiresAt).isEqualTo(account.sessionCreatedAt.plus(Duration.ofDays(1)))
        // Invited accounts are stored with emailVerified false; their email is still the invite's.
        assertThat(database.jdbc.sql("""select "emailVerified" from "user" where "id" = ?""").param(person.id).query(Boolean::class.java).single()).isFalse()
        assertThat(account.emailVerified).isTrue()
        database.jdbc.sql("""update "user" set "role" = 'premium' where "id" = ?""").param(person.id).update()
        assertThat(outcome(check.checkSession(sessionId))).isEqualTo("premium")
        database.jdbc.sql("""update "user" set "role" = 'owner' where "id" = ?""").param(person.id).update()
        assertThat(outcome(check.checkSession(sessionId))).isEqualTo("not_allowed")
        database.jdbc.sql("""update "user" set "role" = 'member' where "id" = ?""").param(person.id).update()
        clock.advance(Duration.ofHours(23))
        assertThat(outcome(check.checkSession(sessionId))).isEqualTo("member")
        clock.advance(Duration.ofMillis(1))
        assertThat(outcome(check.checkSession(sessionId))).isEqualTo("signed_out")
        clock.advance(Duration.ofHours(-23).minusMillis(1))
        database.jdbc.sql("""delete from "session" where "id" = ?""").param(sessionId).update()
        assertThat(outcome(check.checkSession(sessionId))).isEqualTo("signed_out")
    }

    @Test
    fun `checkSession that fails is unavailable, and with sign-in off not configured`() {
        val check = app.bean<AccountCheck>()
        val sessionId = sessionIdOf(signedIn(Case("member", "member@example.com")))
        LogCapture().use { logs ->
            app.database.failing = true
            try {
                assertThat(check.checkSession(sessionId)).isEqualTo(AccountResult.Refused.UNAVAILABLE)
            } finally {
                app.database.failing = false
            }
            assertThat(logs.lines.any { it.startsWith("Session check failed.") }).isTrue()
        }
        TestApp.start(emptyMap()).use { off ->
            assertThat(off.bean<AccountCheck>().checkSession(sessionId)).isEqualTo(AccountResult.Refused.NOT_CONFIGURED)
        }
    }

    @Test
    fun `H15 no cookie, a made-up one or one signed with another secret is signed out with no database call`() {
        val live = signedIn(Case("owner", TestEnv.OWNER_EMAIL))
        assertThat(check(live).status).isEqualTo(200)
        val token = live.substringAfter('=').substringBefore('.')
        val forged = "better-auth.session_token=${CookieSigner("another secret of the same kind!").sign(token)}"
        app.database.reset()
        for (cookie in listOf(null, "theme=dark", "better-auth.session_token=$token", "better-auth.session_token=$token.${"A".repeat(43)}=", forged, "better-auth.two_factor=${fixtures.signer.sign(token)}")) {
            val answer = check(cookie)
            assertThat(answer.status).`as`(cookie).isEqualTo(401)
            assertThat(answer.text).isEqualTo("""{"error":"Sign in to continue.","code":"signed_out"}""")
        }
        assertThat(app.database.connections).isZero()
        assertThat(check(fixtures.sessionCookie("no-such-token")).status).isEqualTo(401)
        assertThat(app.database.connections).isEqualTo(1)
    }

    @Test
    fun `a session check that fails is unavailable, and logged`() {
        val live = signedIn(Case("owner", TestEnv.OWNER_EMAIL))
        LogCapture().use { logs ->
            app.database.failing = true
            try {
                val answer = check(live)
                assertThat(answer.status).isEqualTo(503)
                assertThat(answer.text).isEqualTo("""{"error":"Sign-in is temporarily unavailable.","code":"unavailable"}""")
            } finally {
                app.database.failing = false
            }
            assertThat(logs.lines.any { it.startsWith("Session check failed.") }).isTrue()
        }
    }

    @Test
    fun `a session is good through its last millisecond`() {
        val clock = app.bean<MutableClock>()
        val person = fixtures.person("edge@example.com", "member")
        val token = fixtures.session(person.id, true, clock.instant().minus(Duration.ofDays(1)), Duration.ofDays(1))
        assertThat(check(fixtures.sessionCookie(token)).status).isEqualTo(200)
        clock.advance(Duration.ofMillis(1))
        assertThat(check(fixtures.sessionCookie(token)).status).isEqualTo(401)
        clock.advance(Duration.ofMillis(-1))
    }

    @Test
    fun `with sign-in off the check is not configured`() {
        TestApp.start(emptyMap(), CheckRoute::class.java).use { off ->
            val answer = off.client().get("/api/stub/check", mapOf("Cookie" to fixtures.sessionCookie("token-1")))
            assertThat(answer.status).isEqualTo(503)
            assertThat(answer.text).isEqualTo("""{"error":"Sign-in is not configured.","code":"not_configured"}""")
        }
    }

    @Test
    fun `pages and menus follow contract app json`() {
        val contract = AppContract.current
        val archive = AppPage("https://archive.gahyki.com/api/auth/sign-in", "Archive", "A small drive for your files.", Role.PREMIUM)
        assertThat(contract.pages).containsExactly(archive)
        assertThat(contract.menuFor(Role.MEMBER)).isEmpty()
        assertThat(contract.menuFor(Role.PREMIUM)).containsExactly(MenuItem(archive.href, archive.label, archive.description))
        assertThat(contract.appDir).isEqualTo("dist")
        assertThat(Role.OWNER.rankAtLeast(Role.PREMIUM)).isTrue()
        assertThat(Role.MEMBER.rankAtLeast(Role.PREMIUM)).isFalse()
        val registration = RegistrationContract.current
        assertThat(registration.error("INVALID_INVITE").status).isEqualTo(401)
        assertThat(registration.inviteTtlMs).isEqualTo(604_800_000)
    }

    @Test
    fun `the Kotlin patterns, issuer, password lengths and name length are contract registration json's`() {
        val json = Contracts.read("contract/registration.json") as JsonObject
        fun text(name: String) = (json[name] as JsonString).value
        fun number(name: String) = (json[name] as JsonNumber).text.toInt()
        assertThat(Patterns.shown(Patterns.INVITE_TOKEN)).isEqualTo("/${text("inviteToken")}/")
        assertThat(Patterns.shown(Patterns.TOTP_CODE)).isEqualTo("/${text("totpCode")}/")
        assertThat(Patterns.shown(Patterns.BACKUP_CODE)).isEqualTo("/${text("backupCode")}/")
        assertThat(Totp.ISSUER).isEqualTo(text("totpIssuer"))
        assertThat(Passwords.MIN_LENGTH).isEqualTo(number("passwordMinLength"))
        assertThat(Passwords.MAX_LENGTH).isEqualTo(number("passwordMaxLength"))
        // The SPA's name limit is the contact form's, which the server applies.
        assertThat(ContactText.NAME_MAX).isEqualTo(number("nameMaxLength"))
        assertThat(RegistrationContract.current.nameMaxLength).isEqualTo(ContactText.NAME_MAX)
    }

    @Test
    fun `the account's own routes and the delete word come from contract registration json`() {
        val registration = RegistrationContract.current
        assertThat(listOf(registration.accountNamePath, registration.accountDeletePath, registration.deleteConfirm))
            .containsExactly("/account/name", "/account/delete", "delete")
    }
}
