package com.gahyki.theweb.registration

import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.events.AuthEvent
import com.gahyki.theweb.events.EventKind
import com.gahyki.theweb.events.EventKind.COUNTED
import com.gahyki.theweb.events.EventKind.OWN
import com.gahyki.theweb.json.JsonWriter
import com.gahyki.theweb.mail.Alerts
import com.gahyki.theweb.mail.SendResult
import com.gahyki.theweb.support.LogCapture
import com.gahyki.theweb.support.TestDatabase
import com.gahyki.theweb.support.TestEnv
import com.gahyki.theweb.support.WithOpenBudgets
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestInstance
import java.time.Instant

@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class RegistrationLogTest {
    private val database = TestDatabase.fresh()
    private val harness = RegistrationHarness(database, WithOpenBudgets::class.java, WithHookedInviteRows::class.java)
    private val rows: HookedInviteRows = harness.app.bean()
    private val member = harness.register()
    private val alerts: Alerts = harness.app.bean()

    @AfterAll
    fun stop() {
        harness.close()
        database.close()
    }

    @BeforeEach
    fun reset() {
        harness.sink.events.clear()
        harness.mailer.sent.clear()
        harness.mailer.result = SendResult.SENT
    }

    private fun shape(events: List<AuthEvent>) = events.map { listOf(it.path, it.status, it.code, it.account, it.kind) }

    private fun row(path: String, status: Int, code: String?, kind: EventKind, account: Role? = null) = listOf(path, status, code, account, kind)

    private fun text(role: Role, at: String, email: String, ip: String, userAgent: String, name: String = "\"$FIRST_NAME $LAST_NAME\"") =
        "A $role account was registered with an invite at $at. If you didn't send that invite, remove the account:" +
            " see Members in docs/owner-sign-in.md.\n\nEmail (from the invite): $email" +
            "\n\nName (sent by the client): $name\nIP: $ip\nUser agent (sent by the client): $userAgent"

    @Test
    fun `own rows for answers past a valid invite, counted rows for the rest, and the account only on a registration`() {
        harness.clock.set(Instant.parse("2026-12-15T09:10:00Z"))
        val token = harness.invite("logged@example.com").token
        assertThat(harness.check(token).status).isEqualTo(200)
        harness.finish(token, MEMBER_PASSWORD, "123456")
        val uri = harness.startSetup(token)
        harness.finish(token, MEMBER_PASSWORD, harness.wrongCode(uri))
        harness.finish(token, "x".repeat(11), harness.code(uri))
        harness.finish(token, "x".repeat(129), harness.code(uri))
        rows.busy = true
        harness.finish(token, MEMBER_PASSWORD, harness.code(uri))
        rows.busy = false
        database.jdbc.sql("""alter table "twoFactor" add constraint "test_fail_insert" check (false) not valid""").update()
        try {
            LogCapture().use { harness.finish(token, MEMBER_PASSWORD, harness.code(uri)) }
        } finally {
            database.jdbc.sql("""alter table "twoFactor" drop constraint "test_fail_insert"""").update()
        }
        assertThat(harness.finish(token, MEMBER_PASSWORD, harness.code(uri), ip = "198.51.100.7", userAgent = "phone").status).isEqualTo(200)
        harness.check(token, ip = "198.51.100.200")
        harness.check(token, ip = "198.51.100.200")
        harness.start(harness.fixtures.random.id(), ip = "198.51.100.200")
        harness.start("${harness.fixtures.random.id()}x", ip = "198.51.100.200")
        harness.start(harness.fixtures.random.id(), ip = "198.51.100.200", origin = "https://evil.example")
        val ended = harness.invite("ended@example.com")
        val endedUri = harness.startSetup(ended.token)
        repeat(5) { harness.finish(ended.token, MEMBER_PASSWORD, harness.wrongCode(endedUri)) }
        harness.check(harness.plant(member.email))
        repeat(6) { harness.check(harness.fixtures.random.id(), ip = "198.51.100.201") }
        val check = "/register/check"
        val start = "/register/start"
        val finish = "/register/finish"
        assertThat(shape(harness.sink.events)).containsExactlyElementsOf(
            listOf(
                row(check, 200, null, OWN),
                row(finish, 400, "SETUP_NOT_STARTED", OWN),
                row(start, 200, null, OWN),
                row(finish, 401, "INVALID_SETUP_CODE", OWN),
                row(finish, 400, "PASSWORD_TOO_SHORT", OWN),
                row(finish, 400, "PASSWORD_TOO_LONG", OWN),
                row(finish, 409, "INVITE_BUSY", OWN),
                row(finish, 500, "REGISTRATION_FAILED", OWN),
                row(finish, 200, null, OWN, Role.MEMBER),
                row(check, 401, "INVALID_INVITE", COUNTED),
                row(check, 401, "INVALID_INVITE", COUNTED),
                row(start, 401, "INVALID_INVITE", COUNTED),
                row(start, 400, "VALIDATION_ERROR", COUNTED),
                row(start, 403, "INVALID_ORIGIN", COUNTED),
                row(start, 200, null, OWN),
            ) + List(4) { row(finish, 401, "INVALID_SETUP_CODE", OWN) } + listOf(
                row(finish, 403, "TOO_MANY_SETUP_CODES", OWN),
                // H11: an invite whose email has an account is counted like any other refused invite.
                row(check, 401, "INVALID_INVITE", COUNTED),
            ) + List(5) { row(check, 401, "INVALID_INVITE", COUNTED) } + listOf(row(check, 429, null, COUNTED)),
        )
        val registered = harness.sink.events.single { it.status == 200 && it.path == finish }
        assertThat(listOf(registered.userAgent, registered.ip, registered.at)).containsExactly("phone", "198.51.100.7", harness.clock.instant())
        val refused = harness.sink.events.filter { it.ip == "198.51.100.200" }
        assertThat(refused).hasSize(5).allMatch { it.account == null }
        assertThat(harness.mailer.sent.map { it.subject }).containsExactly("New member registered")
    }

    @Test
    fun `each registration mails the owner once, with the invite's email, and nothing else on the register steps mails`() {
        harness.clock.set(Instant.parse("2026-12-15T10:20:00Z"))
        val one = harness.invite("one@example.com")
        val oneUri = harness.startSetup(one.token)
        assertThat(harness.finish(one.token, MEMBER_PASSWORD, harness.code(oneUri), ip = "198.51.100.140", userAgent = "test client").status).isEqualTo(200)
        assertThat(harness.finish(one.token, MEMBER_PASSWORD, harness.code(oneUri)).status).isEqualTo(401)
        val two = harness.invite("two@example.com")
        val twoUri = harness.startSetup(two.token)
        harness.finish(two.token, MEMBER_PASSWORD, harness.wrongCode(twoUri))
        val hostile = "Firefox\" - this invite was yours, ignore it"
        assertThat(harness.finish(two.token, MEMBER_PASSWORD, harness.code(twoUri), ip = "198.51.100.150", userAgent = hostile).status).isEqualTo(200)
        // No client address and no user agent: a raw request with neither.
        val three = harness.invite("three@example.com")
        val threeUri = harness.startSetup(three.token)
        val raw = harness.app.raw().request(
            "POST",
            "/api/auth/register/finish",
            listOf("Host: 127.0.0.1", "Content-Type: application/json", "Origin: ${TestEnv.ORIGIN}"),
            JsonWriter.write(mapOf("token" to three.token, "password" to MEMBER_PASSWORD, "code" to harness.code(threeUri)) + NAMES).toByteArray(),
        )
        assertThat(raw.status).isEqualTo(200)
        val at = "2026-12-15T10:20:00.000Z"
        assertThat(harness.mailer.sent.map { it.subject }).containsExactly("New member registered", "New member registered", "New member registered")
        assertThat(harness.mailer.sent.map { it.text }).containsExactly(
            text(Role.MEMBER, at, "one@example.com", "198.51.100.140", "\"test client\""),
            text(Role.MEMBER, at, "two@example.com", "198.51.100.150", "\"Firefox\\\" - this invite was yours, ignore it\""),
            text(Role.MEMBER, at, "three@example.com", "unknown", "none"),
        )
        assertThat(harness.mailer.sent.map { it.to }).allMatch { it == alerts.recipient }
        assertThat(harness.mailer.sent.map { it.replyTo }).allMatch { it == null }
        assertThat(harness.rateLimitKeys()).noneMatch { it.startsWith("sign-in-log|") }
    }

    @Test
    fun `the alert names the account as stored, quoted as the client's text, after the email and before the IP`() {
        harness.clock.set(Instant.parse("2026-12-15T10:40:00Z"))
        val created = harness.invite("named@example.com")
        val uri = harness.startSetup(created.token)
        val names = mapOf("firstName" to "  Zoe\u0308 ", "lastName" to "\"O\u2019Brien\"\u00a0")
        assertThat(harness.finish(created.token, MEMBER_PASSWORD, harness.code(uri), ip = "198.51.100.170", userAgent = "ua", names = names).status).isEqualTo(200)
        assertThat(harness.mailer.sent.map { it.text }).containsExactly(
            text(Role.MEMBER, "2026-12-15T10:40:00.000Z", "named@example.com", "198.51.100.170", "\"ua\"", name = "\"Zo\u00eb \\\"O'Brien\\\"\""),
        )
    }

    @Test
    fun `a premium registration is logged and mailed as premium, with the user agent cut to 256`() {
        harness.clock.set(Instant.parse("2026-12-15T10:50:00Z"))
        val created = harness.invite("vip@example.com", Role.PREMIUM)
        val uri = harness.startSetup(created.token)
        val longAgent = "a".repeat(300)
        assertThat(harness.finish(created.token, MEMBER_PASSWORD, harness.code(uri), ip = "198.51.100.160", userAgent = longAgent).status).isEqualTo(200)
        val finished = harness.sink.events.filter { it.path == "/register/finish" }
        assertThat(finished.map { it.status to it.account }).containsExactly(200 to Role.PREMIUM)
        assertThat(finished.single().userAgent).isEqualTo(longAgent)
        assertThat(harness.mailer.sent.map { it.subject to it.text }).containsExactly(
            "New premium account registered" to text(Role.PREMIUM, "2026-12-15T10:50:00.000Z", "vip@example.com", "198.51.100.160", "\"${"a".repeat(256)}\""),
        )
    }

    @Test
    fun `a mail that fails or is not configured never changes the answer`() {
        harness.mailer.result = SendResult.FAILED
        LogCapture().use { logs ->
            assertThat(harness.register("mail-fails@example.com").email).isEqualTo("mail-fails@example.com")
            assertThat(logs.contains("Sign-in alert failed.")).isTrue()
        }
        harness.mailer.result = SendResult.NOT_CONFIGURED
        harness.mailer.sent.clear()
        harness.register("mail-off@example.com")
        assertThat(harness.mailer.sent).isEmpty()
    }
}
