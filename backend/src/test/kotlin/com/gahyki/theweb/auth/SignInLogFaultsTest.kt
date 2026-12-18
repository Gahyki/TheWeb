package com.gahyki.theweb.auth

import com.gahyki.theweb.auth.AuthHarness.Companion.key
import com.gahyki.theweb.mail.SendResult
import com.gahyki.theweb.support.LogCapture
import com.gahyki.theweb.support.RecordingMailer
import com.gahyki.theweb.support.SecretScan
import com.gahyki.theweb.support.WithRecordingMailer
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import java.sql.Timestamp
import java.time.Duration
import java.time.Instant

/** The sign-in log when its writes, its slot or its prune fail; each test on its own database. */
class SignInLogFaultsTest {
    private fun harness() = AuthHarness(configs = listOf(WithOpenAuthBudgets::class.java, WithRecordingMailer::class.java))

    private fun AuthHarness.mailer() = app.bean<RecordingMailer>()

    private fun AuthHarness.junk() = post(
        SignInPaths.VERIFY_TOTP,
        mapOf("code" to "000000"),
        cookie = "${AuthHarness.TWO_FACTOR}=${fixtures.signer.sign("2fa-" + "J".repeat(20))}",
    )

    private fun AuthHarness.oldRow(id: String = "old") {
        jdbc.sql("""insert into "authEvent" ("id", "createdAt", "path", "status", "count") values (?, ?, '/sign-in/email', 401, 1)""")
            .params(id, Timestamp.from(clock.instant().minus(Duration.ofDays(91)))).update()
    }

    private fun AuthHarness.hasRow(id: String) =
        jdbc.sql("""select count(*) from "authEvent" where "id" = ?""").param(id).query(Int::class.java).single() > 0

    /** Each line's fixed sentence, without the error text after it. */
    private fun sentence(line: String) = line.substringBefore(". ").let { if (it.endsWith(".")) it else "$it." }

    private fun LogCapture.signInLines() = lines.filter { it.startsWith("Sign-in") }.map(::sentence)

    private fun AuthHarness.raiseOn(name: String, sql: String) {
        jdbc.sql("""create function $name() returns trigger language plpgsql as 'begin raise exception ''$name''; end'""").update()
        jdbc.sql(sql.replace("@", name)).update()
    }

    @Test
    fun `a failed write still mails, even when the hour's slot can't be taken, and skips the prune`() {
        harness().use { harness ->
            val owner = harness.fixtures.owner()
            harness.oldRow()
            harness.jdbc.sql("""alter table "authEvent" add constraint "no_rows" check (false) not valid""").update()
            harness.jdbc.sql("""alter table "rateLimit" add constraint "no_wrong_code_slot" check ("key" not like 'sign-in-log|wrong-code|%') not valid""").update()
            LogCapture().use { logs ->
                assertThat(harness.signIn(owner).second.status).isEqualTo(200)
                assertThat(harness.signIn(owner, code = harness.wrongCode(owner)).second.status).isEqualTo(401)
                assertThat(harness.mailer().sent.map { it.subject }).containsExactly("Owner sign-in", "Wrong sign-in code")
                assertThat(harness.junk().status).isEqualTo(401)
                // Two password steps, two code checks, the wrong code's slot, then the counted row.
                assertThat(logs.signInLines()).containsExactly(
                    "Sign-in log write failed.",
                    "Sign-in log write failed.",
                    "Sign-in log write failed.",
                    "Sign-in log write failed.",
                    "Sign-in alert claim failed.",
                    "Sign-in log write failed.",
                )
            }
            assertThat(harness.hasRow("old")).isTrue()
        }
    }

    @Test
    fun `prunes once an hour, and a failed prune still mails and logs as a failed prune`() {
        harness().use { harness ->
            val owner = harness.fixtures.owner()
            harness.clock.set(Instant.parse("2026-12-13T05:30:00Z"))
            harness.raiseOn("refuse_event_delete", """create trigger @ before delete on "authEvent" for each statement execute function @()""")
            LogCapture().use { logs ->
                assertThat(harness.signIn(owner).second.status).isEqualTo(200)
                assertThat(harness.mailer().sent.map { it.subject }).containsExactly("Owner sign-in")
                assertThat(logs.signInLines()).containsExactly("Sign-in log prune failed.")
                harness.clock.advance(Duration.ofHours(1))
                assertThat(harness.post(SignInPaths.SIGN_IN, mapOf("email" to owner.email, "password" to "not it")).status).isEqualTo(401)
                assertThat(logs.signInLines()).containsExactly("Sign-in log prune failed.", "Sign-in log prune failed.")
            }
        }
    }

    @Test
    fun `a slot that can't be given back is logged, and the prune still runs`() {
        harness().use { harness ->
            val owner = harness.fixtures.owner()
            harness.mailer().result = SendResult.FAILED
            harness.clock.set(Instant.parse("2026-12-13T20:58:00Z"))
            harness.raiseOn(
                "refuse_slot_return",
                """create trigger @ before update on "rateLimit" for each row when (new."count" < old."count") execute function @()""",
            )
            val step = harness.passwordStep(owner)
            harness.oldRow()
            // Into the next hour, so the code check is the hour's first logged answer.
            harness.clock.advance(Duration.ofMinutes(3))
            LogCapture().use { logs ->
                assertThat(key(harness.post(SignInPaths.VERIFY_TOTP, mapOf("code" to harness.wrongCode(owner)), cookie = step))).isEqualTo("401 INVALID_CODE")
                assertThat(logs.signInLines()).containsExactly("Sign-in alert failed.", "Sign-in alert claim failed.")
            }
            assertThat(harness.hasRow("old")).isFalse()
        }
    }

    @Test
    fun `with the database down, a sign-in answers Express's 500, as its budget came before Better Auth's router, and the lost row is logged`() {
        harness().use { harness ->
            harness.app.database.failing = true
            LogCapture().use { logs ->
                val answer = harness.post(SignInPaths.SIGN_IN, mapOf("email" to "owner@example.com", "password" to "a long passphrase"))
                assertThat(answer.status).isEqualTo(500)
                assertThat(answer.text).isEqualTo("""{"error":"Internal server error."}""")
                assertThat(logs.lines.filter { it.startsWith("Unhandled") || it.startsWith("Sign-in") }.map(::sentence))
                    .containsExactly("Unhandled API error.", "Sign-in log write failed.")
            }
        }
    }

    @Test
    fun `H27 a failed session insert puts no row value in the logs`() {
        harness().use { harness ->
            val owner = harness.fixtures.owner()
            harness.signIn(owner)
            harness.jdbc.sql("""alter table "session" add constraint "no_sessions" check (false) not valid""").update()
            LogCapture().use { logs ->
                val answer = harness.signIn(owner)
                assertThat(answer.second.status).isEqualTo(500)
                assertThat(answer.second.body).isEmpty()
                assertThat(logs.contains("Unhandled API error.")).isTrue()
                val secrets = listOf(owner.password, owner.totpSecret) + owner.backupCodes
                assertThat(SecretScan.inLogs(logs.lines, secrets, SecretScan.storedForms(harness.jdbc) + owner.id)).isEmpty()
                assertThat(logs.lines).noneMatch { "Failing row" in it }
                // Other 500s add no unreadable-secret line.
                assertThat(logs.lines).noneMatch { it.startsWith("Sign-in: BETTER_AUTH_SECRET") }
            }
            // The driver's own message holds no row values either, so no log line can.
            val rows = harness.app.bean<AuthRows>()
            val error = runCatching { rows.insertSession(owner.id, "203.0.113.9", "agent", true, harness.clock.instant(), 60) }.exceptionOrNull()
            val text = generateSequence(error) { it.cause }.joinToString("\n") { it.message ?: "" }
            assertThat(text).contains("no_sessions").doesNotContain(owner.id).doesNotContain("203.0.113.9").doesNotContain("Failing row")
        }
    }

    @Test
    fun `a whole sign-in leaves no plain secret in the rows or the logs`() {
        harness().use { harness ->
            val owner = harness.fixtures.owner()
            LogCapture().use { logs ->
                harness.signIn(owner, code = harness.wrongCode(owner))
                harness.signIn(owner)
                harness.signIn(owner, SignInPaths.VERIFY_BACKUP_CODE, owner.backupCodes[0])
                harness.post(SignInPaths.SIGN_IN, mapOf("email" to owner.email, "password" to "the wrong passphrase"))
                val secrets = listOf(owner.password, owner.totpSecret, "the wrong passphrase") + owner.backupCodes
                assertThat(SecretScan.inRows(harness.jdbc, secrets)).isEmpty()
                assertThat(SecretScan.inLogs(logs.lines, secrets, SecretScan.storedForms(harness.jdbc))).isEmpty()
            }
        }
    }
}
