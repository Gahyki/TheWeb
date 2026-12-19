package com.gahyki.theweb.registration

import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.crypto.Base32Text
import com.gahyki.theweb.crypto.SecretBox
import com.gahyki.theweb.crypto.Totp
import com.gahyki.theweb.events.EventKind
import com.gahyki.theweb.mail.Mail
import com.gahyki.theweb.mail.Mailer
import com.gahyki.theweb.mail.SendResult
import com.gahyki.theweb.registration.RegistrationHarness.Companion.assertApiJson
import com.gahyki.theweb.registration.RegistrationHarness.Companion.backupCodesOf
import com.gahyki.theweb.registration.RegistrationHarness.Companion.codeOf
import com.gahyki.theweb.support.TotpHelper.secretOf
import com.gahyki.theweb.support.LogCapture
import com.gahyki.theweb.support.SecretScan
import com.gahyki.theweb.support.TestDatabase
import com.gahyki.theweb.support.TestEnv
import com.gahyki.theweb.support.WithOpenBudgets
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestInstance
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Primary
import java.time.Duration

/** A mailer that breaks its rule and throws. */
@TestConfiguration(proxyBeanMethods = false)
class WithThrowingMailer {
    @Bean
    @Primary
    fun throwingMailer(): Mailer = object : Mailer {
        override val configured: Boolean get() = throw IllegalStateException("the mailer is down")

        override fun send(mail: Mail): SendResult = throw IllegalStateException("the mailer is down")
    }
}

@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class RegistrationFailureTest {
    private val database = TestDatabase.fresh()
    private val harness = RegistrationHarness(database, WithOpenBudgets::class.java, WithRecordingPasswordHash::class.java)
    private val hashes: RecordingPasswordHash = harness.app.bean()

    @AfterAll
    fun stop() {
        harness.close()
        database.close()
    }

    private fun <T> refusingInserts(table: String, check: String = "false", work: () -> T): T {
        database.jdbc.sql("""alter table "$table" add constraint "test_fail_insert" check ($check) not valid""").update()
        try {
            return work()
        } finally {
            database.jdbc.sql("""alter table "$table" drop constraint "test_fail_insert"""").update()
        }
    }

    private fun accounts(email: String) = database.jdbc.sql(
        """select count(*) from "user" u join "account" a on a."userId" = u."id" join "twoFactor" t on t."userId" = u."id" where u."email" = ?""",
    ).param(email).query(Int::class.java).single()

    @Test
    fun `a failed finish write rolls back - 500, no account, the invite as it was with its count, nothing secret printed, and a retry works`() {
        val email = "rollback@example.com"
        val token = harness.invite(email).token
        val uri = harness.startSetup(token)
        assertThat(codeOf(harness.finish(token, MEMBER_PASSWORD, harness.wrongCode(uri)))).isEqualTo("INVALID_SETUP_CODE")
        val before = harness.store.read(token, harness.clock.instant())!!.record
        LogCapture().use { logs ->
            val failed = refusingInserts("twoFactor") { harness.finish(token, MEMBER_PASSWORD, harness.code(uri)) }
            assertThat(failed.status).isEqualTo(500)
            assertThat(failed.text).isEqualTo("""{"message":"Registration failed. Try again.","code":"REGISTRATION_FAILED"}""")
            assertThat(harness.users(email)).isZero()
            assertThat(harness.store.read(token, harness.clock.instant())!!.record).isEqualTo(before)
            assertThat(before.wrongCodes).isEqualTo(1)
            assertThat(logs.lines).anyMatch { it.startsWith("Registration failed. ") && "violates check constraint \"test_fail_insert\"" in it }
            val secret = String(Base32Text.decode(secretOf(uri)))
            assertThat(SecretScan.inLogs(logs.lines, listOf(token, MEMBER_PASSWORD, secretOf(uri), secret, before.setup!!.secret, before.setup.backupCodes))).isEmpty()
        }
        val retried = harness.finish(token, MEMBER_PASSWORD, harness.code(uri))
        assertThat(retried.status).isEqualTo(200)
        assertThat(accounts(email)).isEqualTo(1)
    }

    @Test
    fun `a failed start write keeps the invite as it was, with its key and count, and a retry works`() {
        val token = harness.invite("start-rollback@example.com").token
        val uri = harness.startSetup(token)
        assertThat(codeOf(harness.finish(token, MEMBER_PASSWORD, harness.wrongCode(uri)))).isEqualTo("INVALID_SETUP_CODE")
        val before = harness.store.read(token, harness.clock.instant())!!.record
        LogCapture().use { logs ->
            // Refuses new rows with a setup, as a start writes; rows already there stay.
            val failed = refusingInserts("verification", """"value" not like '%"setup"%'""") { harness.start(token) }
            assertThat(failed.status to failed.text).isEqualTo(500 to "")
            assertThat(logs.lines).anyMatch { it.startsWith("Unhandled API error.") }
            assertThat(SecretScan.inLogs(logs.lines, listOf(token, before.setup!!.secret))).isEmpty()
        }
        assertThat(harness.store.read(token, harness.clock.instant())!!.record).isEqualTo(before)
        val retried = harness.startSetup(token)
        assertThat(codeOf(harness.finish(token, MEMBER_PASSWORD, harness.code(retried)))).isEqualTo("200")
        val events = harness.sink.events.filter { it.path == "/register/start" && it.status == 500 }
        assertThat(events.map { it.code to it.kind }).containsExactly(null to EventKind.COUNTED)
    }

    @Test
    fun `a database failure at the budget or the per-IP limit answers Express's 500 on every step, logs it, and changes nothing`() {
        val token = harness.invite("limits-down@example.com").token
        val uri = harness.startSetup(token)
        val before = harness.stored()
        // Every row refused, so the budget fails; then only the per-IP rows, so the budget is taken and the limit fails.
        for (check in listOf("false", """"key" like 'global|%'""")) {
            LogCapture().use { logs ->
                for (path in STEPS) {
                    val body = when (path) {
                        "/register/finish" -> mapOf("token" to token, "password" to MEMBER_PASSWORD, "code" to harness.code(uri)) + NAMES
                        "/register/start" -> mapOf("token" to token) + NAMES
                        else -> mapOf("token" to token)
                    }
                    val ip = harness.nextIp()
                    val failed = refusingInserts("rateLimit", check) { harness.post(path, body, ip = ip) }
                    assertThat(failed.status to failed.text).`as`("$check $path").isEqualTo(500 to """{"error":"Internal server error."}""")
                    assertApiJson(failed)
                    val event = harness.sink.events.last()
                    assertThat(listOf(event.path, event.status, event.code, event.kind, event.ip)).containsExactly(path, 500, null, EventKind.COUNTED, ip)
                }
                assertThat(logs.lines.filter { it.startsWith("Unhandled API error.") }).`as`(check).hasSize(3)
                    .allMatch { it.startsWith("""Unhandled API error. ERROR: new row for relation "rateLimit" violates check constraint "test_fail_insert"""") }
            }
        }
        assertThat(harness.stored()).isEqualTo(before)
        assertThat(harness.finish(token, MEMBER_PASSWORD, harness.code(uri)).status).isEqualTo(200)
    }

    @Test
    fun `a setup this secret can't open answers 500 REGISTRATION_FAILED before any code is counted or password hashed, and a new start works`() {
        val secret = harness.fixtures.random.text(Registration.SECRET_LENGTH)
        val other = SecretBox("another app's secret")
        val ours = SecretBox(TestEnv.SECRET)
        val codes = """["aaaaa-bbbbb"]"""
        val cases = listOf(
            InviteSetup(other.encrypt(secret), other.encrypt(codes)) to "The value doesn't open with this secret.",
            InviteSetup("${SecretBox.ENVELOPE}1$${ours.encrypt(secret)}", "${SecretBox.ENVELOPE}1$${ours.encrypt(codes)}") to
                "The value uses the BETTER_AUTH_SECRETS envelope.",
        )
        for ((index, case) in cases.withIndex()) {
            val (setup, reason) = case
            val email = "unreadable-$index@example.com"
            val token = harness.fixtures.random.id()
            val record = InviteRecord(email, Role.MEMBER, harness.clock.millis(), 2, setup)
            harness.plantRow(InviteRecord.hashedIdentifier(token), record.serialize(), harness.clock.instant().plus(Duration.ofDays(7)))
            val hashesBefore = hashes.made.size
            LogCapture().use { logs ->
                val failed = harness.finish(token, MEMBER_PASSWORD, Totp.code(Totp.key(secret), Totp.step(harness.clock.millis())))
                assertThat(failed.status to failed.text).`as`(reason).isEqualTo(500 to """{"message":"Registration failed. Try again.","code":"REGISTRATION_FAILED"}""")
                assertThat(logs.lines).contains("Registration failed. $reason")
            }
            assertThat(harness.store.read(token, harness.clock.instant())?.record).`as`(reason).isEqualTo(record)
            assertThat(hashes.made.size).isEqualTo(hashesBefore)
            assertThat(harness.users(email)).isZero()
            val uri = harness.startSetup(token)
            assertThat(harness.finish(token, MEMBER_PASSWORD, harness.code(uri)).status).`as`(reason).isEqualTo(200)
        }
    }

    @Test
    fun `a sign-in log that can't write or a mailer that throws changes no answer, so a finish still gets 200 with its backup codes`() {
        TestDatabase.fresh().use { fresh ->
            fresh.jdbc.sql("""alter table "authEvent" add constraint "test_fail_insert" check (false) not valid""").update()
            RegistrationHarness(fresh, WithOpenBudgets::class.java, sinkConfig = null, mailerConfig = WithThrowingMailer::class.java).use { app ->
                LogCapture().use { logs ->
                    val token = app.invite("unlogged@example.com").token
                    assertThat(app.check(token).status).isEqualTo(200)
                    val uri = app.startSetup(token)
                    assertThat(codeOf(app.finish(token, MEMBER_PASSWORD, app.wrongCode(uri)))).isEqualTo("INVALID_SETUP_CODE")
                    assertThat(codeOf(app.post("/register/check", mapOf("token" to token), origin = "https://evil.example"))).isEqualTo("INVALID_ORIGIN")
                    assertThat(codeOf(app.post("/register/check", mapOf("token" to "x")))).isEqualTo("VALIDATION_ERROR")
                    val finished = app.finish(token, MEMBER_PASSWORD, app.code(uri))
                    assertThat(finished.status).`as`(finished.text).isEqualTo(200)
                    assertThat(backupCodesOf(finished)).hasSize(10)
                    assertThat(app.users("unlogged@example.com")).isEqualTo(1)
                    assertThat(logs.lines.filter { it.startsWith("Sign-in log write failed. ") }).hasSize(6)
                    assertThat(logs.lines).contains("Sign-in alert failed. the mailer is down")
                    assertThat(logs.lines).noneMatch { it.startsWith("Unhandled") }
                }
            }
        }
    }

    @Test
    fun `H27 a failed user, account or twoFactor insert puts no hash, ciphertext or email in the logs`() {
        for (table in listOf("user", "account", "twoFactor")) {
            val email = "h27-$table@example.com"
            val token = harness.invite(email).token
            val uri = harness.startSetup(token)
            val setup = harness.store.read(token, harness.clock.instant())!!.record.setup!!
            val hashesBefore = hashes.made.size
            LogCapture().use { logs ->
                val failed = refusingInserts(table) { harness.finish(token, MEMBER_PASSWORD, harness.code(uri)) }
                assertThat(codeOf(failed)).`as`(table).isEqualTo("REGISTRATION_FAILED")
                val hash = hashes.made.drop(hashesBefore).single()
                assertThat(logs.lines).`as`(table).anyMatch { "test_fail_insert" in it }
                assertThat(SecretScan.inLogs(logs.lines, listOf(MEMBER_PASSWORD, token), listOf(hash, hash.substringAfter(':'), setup.secret, setup.backupCodes, email)))
                    .`as`(table).isEmpty()
            }
        }
    }

    @Test
    fun `no token, password, setup key, code or backup code reaches the logs, the sign-in log or a stored row`() {
        val secrets = ArrayList<String>()
        val codes = ArrayList<String>()
        LogCapture().use { logs ->
            val token = harness.invite("secrets@example.com").token
            val password = "a password no log should hold"
            secrets += listOf(token, password)
            val uri = harness.startSetup(token)
            secrets += listOf(secretOf(uri), String(Base32Text.decode(secretOf(uri))))
            val wrong = harness.wrongCode(uri)
            harness.finish(token, password, wrong)
            harness.finish("${token}x", password, wrong)
            harness.finish(token, password, "12345x")
            harness.post("/register/finish", mapOf("token" to token, "password" to password, "code" to harness.code(uri)) + NAMES, origin = "https://evil.example")
            harness.finish(token, "short", harness.code(uri))
            val code = harness.code(uri)
            assertThat(refusingInserts("twoFactor") { harness.finish(token, password, code) }.status).isEqualTo(500)
            val finished = harness.finish(token, password, harness.code(uri))
            assertThat(finished.status).isEqualTo(200)
            secrets += backupCodesOf(finished)
            harness.check(token)
            codes += listOf(wrong, code, "12345x")
            assertThat(logs.lines).isNotEmpty()
            assertThat(SecretScan.inLogs(logs.lines + harness.sink.events.map { it.toString() } + harness.mailer.sent.map { it.toString() }, secrets + codes)).isEmpty()
        }
        assertThat(SecretScan.inRows(database.jdbc, secrets)).isEmpty()
    }
}
