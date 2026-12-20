package com.gahyki.theweb.integration

import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.crypto.Totp
import com.gahyki.theweb.db.toTimestamp
import com.gahyki.theweb.invites.InviteBook
import com.gahyki.theweb.registration.InviteRecord
import com.gahyki.theweb.registration.NAMES
import com.gahyki.theweb.support.Answer
import com.gahyki.theweb.support.Fixtures
import com.gahyki.theweb.support.MutableClock
import com.gahyki.theweb.support.RecordingMailer
import com.gahyki.theweb.support.TestApp
import com.gahyki.theweb.support.TestDatabase
import com.gahyki.theweb.support.TestEnv
import com.gahyki.theweb.support.TotpHelper.codeAt
import com.gahyki.theweb.support.WithOpenBudgets
import com.gahyki.theweb.support.WithRecordingMailer
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import java.time.Duration

/**
 * The TypeScript backend's register log rows, in order, written by auth's real sign-in log into "authEvent":
 * own rows for answers past a valid invite, counted rows for the rest, the account only on a
 * registration. The busy and failed-write rows need registration's fault hooks and are in its
 * own log test; ALREADY_REGISTERED is now INVALID_INVITE, a counted row (H11).
 */
class RegisterLogTest {
    private data class Row(val path: String, val status: Int, val code: String?, val account: String?, val kind: String, val count: Int)

    @Test
    fun `the register steps' rows, in order, from the real sink`() {
        TestDatabase.fresh().use { database ->
            TestApp.start(TestEnv.signIn(database, mapOf("TRUST_PROXY_HOPS" to "1")), WithOpenBudgets::class.java, WithRecordingMailer::class.java).use { app ->
                val clock: MutableClock = app.bean()
                val book: InviteBook = app.bean()
                val fixtures = Fixtures(database.jdbc)
                fixtures.owner()
                val member = fixtures.person("member@example.com")
                val client = app.client()
                var n = 0
                fun post(step: String, body: Map<String, Any?>, ip: String? = null, origin: String = TestEnv.ORIGIN, userAgent: String? = null): Answer {
                    clock.advance(Duration.ofSeconds(1))
                    n += 1
                    val headers = linkedMapOf("Origin" to origin, "X-Forwarded-For" to (ip ?: "198.51.100.$n"))
                    if (userAgent != null) headers["User-Agent"] = userAgent
                    return client.post("/api/auth/register/$step", if (step == "check") body else body + NAMES, headers)
                }
                val password = "a member's long passphrase"
                val step = { Totp.step(clock.millis()) }

                val token = book.create(TestEnv.OWNER_EMAIL, "logged@example.com", Role.MEMBER, clock.instant()).token
                assertThat(post("check", mapOf("token" to token)).status).isEqualTo(200)
                post("finish", mapOf("token" to token, "password" to password, "code" to "123456"))
                val uri = post("start", mapOf("token" to token)).text("totpURI")
                post("finish", mapOf("token" to token, "password" to password, "code" to wrongCodeAt(uri, step())))
                post("finish", mapOf("token" to token, "password" to "x".repeat(11), "code" to codeAt(uri, step())))
                post("finish", mapOf("token" to token, "password" to "x".repeat(129), "code" to codeAt(uri, step())))
                val done = post("finish", mapOf("token" to token, "password" to password, "code" to codeAt(uri, step())), userAgent = "phone")
                assertThat(done.status).`as`(done.text).isEqualTo(200)
                post("check", mapOf("token" to token), ip = "198.51.100.200")
                post("check", mapOf("token" to token), ip = "198.51.100.200")
                post("start", mapOf("token" to "A".repeat(32)), ip = "198.51.100.200")
                post("start", mapOf("token" to "A".repeat(32) + "x"), ip = "198.51.100.200")
                post("start", mapOf("token" to "A".repeat(32)), ip = "198.51.100.200", origin = "https://evil.example")
                val ended = book.create(TestEnv.OWNER_EMAIL, "ended@example.com", Role.MEMBER, clock.instant()).token
                val endedUri = post("start", mapOf("token" to ended)).text("totpURI")
                repeat(5) { post("finish", mapOf("token" to ended, "password" to password, "code" to wrongCodeAt(endedUri, step()))) }
                val taken = fixtures.random.id()
                val now = clock.instant()
                database.jdbc.sql(
                    """insert into "verification" ("id", "identifier", "value", "expiresAt", "createdAt", "updatedAt") values (?, ?, ?, ?, ?, ?)""",
                ).params(
                    fixtures.random.id(), InviteRecord.hashedIdentifier(taken),
                    """{"kind":"invite","email":"${member.email}","role":"member","createdAt":${now.toEpochMilli()},"wrongCodes":0}""",
                    now.plus(Duration.ofDays(7)).toTimestamp(), now.toTimestamp(), now.toTimestamp(),
                ).update()
                post("check", mapOf("token" to taken))
                repeat(6) { post("check", mapOf("token" to fixtures.random.id()), ip = "198.51.100.201") }

                val rows = database.jdbc.sql(
                    """select "path", "status", "code", "account", "bucket", "count", "userAgent", "ipAddress" from "authEvent" order by "createdAt", "id"""",
                ).query { r, _ ->
                    Row(r.getString(1), r.getInt(2), r.getString(3), r.getString(4), if (r.getString(5) == null) "own" else "counted", r.getInt(6)) to
                        (r.getString(7) to r.getString(8))
                }.list()
                val check = "/register/check"
                val start = "/register/start"
                val finish = "/register/finish"
                assertThat(rows.map { it.first }).containsExactly(
                    Row(check, 200, null, null, "own", 1),
                    Row(finish, 400, "SETUP_NOT_STARTED", null, "own", 1),
                    Row(start, 200, null, null, "own", 1),
                    Row(finish, 401, "INVALID_SETUP_CODE", null, "own", 1),
                    Row(finish, 400, "PASSWORD_TOO_SHORT", null, "own", 1),
                    Row(finish, 400, "PASSWORD_TOO_LONG", null, "own", 1),
                    Row(finish, 200, null, "member", "own", 1),
                    Row(check, 401, "INVALID_INVITE", null, "counted", 2),
                    Row(start, 401, "INVALID_INVITE", null, "counted", 1),
                    Row(start, 400, "VALIDATION_ERROR", null, "counted", 1),
                    Row(start, 403, "INVALID_ORIGIN", null, "counted", 1),
                    Row(start, 200, null, null, "own", 1),
                    Row(finish, 401, "INVALID_SETUP_CODE", null, "own", 1),
                    Row(finish, 401, "INVALID_SETUP_CODE", null, "own", 1),
                    Row(finish, 401, "INVALID_SETUP_CODE", null, "own", 1),
                    Row(finish, 401, "INVALID_SETUP_CODE", null, "own", 1),
                    Row(finish, 403, "TOO_MANY_SETUP_CODES", null, "own", 1),
                    Row(check, 401, "INVALID_INVITE", null, "counted", 1),
                    Row(check, 401, "INVALID_INVITE", null, "counted", 5),
                    Row(check, 429, null, null, "counted", 1),
                )
                val registered = rows.single { it.first.path == finish && it.first.status == 200 }.second
                assertThat(registered.first).isEqualTo("phone")
                assertThat(registered.second).isNotBlank()
                assertThat(app.bean<RecordingMailer>().sent.map { it.subject }).containsExactly("New member registered")
            }
        }
    }
}
