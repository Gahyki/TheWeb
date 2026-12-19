package com.gahyki.theweb.auth

import com.gahyki.theweb.account.DeletedAccount
import com.gahyki.theweb.account.OwnAccountRows
import com.gahyki.theweb.auth.AuthHarness.Companion.key
import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.crypto.CookieSigner
import com.gahyki.theweb.db.Db
import com.gahyki.theweb.events.AuthEvent
import com.gahyki.theweb.events.EventKind
import com.gahyki.theweb.invites.InviteBook
import com.gahyki.theweb.invites.OwnerError
import com.gahyki.theweb.json.JsonWriter
import com.gahyki.theweb.support.Answer
import com.gahyki.theweb.support.Fixtures
import com.gahyki.theweb.support.LogCapture
import com.gahyki.theweb.support.RecordingAuthEventSink
import com.gahyki.theweb.support.RecordingMailer
import com.gahyki.theweb.support.SecretScan
import com.gahyki.theweb.support.TestEnv
import com.gahyki.theweb.support.TotpHelper
import com.gahyki.theweb.support.WithRecordingMailer
import com.gahyki.theweb.support.WithRecordingSink
import com.gahyki.theweb.validation.PersonName
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestInstance
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Primary
import java.time.Duration
import java.time.Instant

/** A hook between the account check and the write, so a test can end the session or account in between. */
class HookedOwnAccountRows(db: Db) : OwnAccountRows(db) {
    /** Runs once, before the next write. */
    @Volatile
    var beforeWrite: (() -> Unit)? = null

    private fun hook() {
        beforeWrite?.let {
            beforeWrite = null
            it()
        }
    }

    override fun setNames(userId: String, sessionId: String, firstName: String, lastName: String, now: Instant): Boolean {
        hook()
        return super.setNames(userId, sessionId, firstName, lastName, now)
    }

    override fun delete(userId: String, sessionId: String): DeletedAccount? {
        hook()
        return super.delete(userId, sessionId)
    }
}

@TestConfiguration(proxyBeanMethods = false)
class WithHookedOwnAccountRows {
    @Bean
    @Primary
    fun hookedOwnAccountRows(db: Db): HookedOwnAccountRows = HookedOwnAccountRows(db)
}

/** POST /api/auth/account/name and /api/auth/account/delete, with /api/me reading what they leave. */
@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class AccountRoutesTest {
    private val harness = AuthHarness(
        configs = listOf(WithOpenAuthBudgets::class.java, WithRecordingSink::class.java, WithRecordingMailer::class.java, WithHookedOwnAccountRows::class.java),
    )
    private val fixtures = harness.fixtures
    private val jdbc get() = harness.jdbc
    private val sink: RecordingAuthEventSink = harness.app.bean()
    private val mailer: RecordingMailer = harness.app.bean()
    private val hooked: HookedOwnAccountRows = harness.app.bean()
    private val owner = fixtures.owner()
    private var counter = 0

    @AfterAll
    fun stop() = harness.close()

    @BeforeEach
    fun reset() {
        sink.events.clear()
        mailer.sent.clear()
        hooked.beforeWrite = null
        harness.app.database.reset()
    }

    private data class SignedIn(val person: Fixtures.Person, val token: String, val cookie: String) {
        val id: String get() = person.id
    }

    /** A session the account check refuses, and the answer it gives; `failing` fails the session read. */
    private data class Refusal(val label: String, val userId: String, val cookie: String, val status: Int, val body: String, val failing: Boolean = false)

    /** A live session, made now: the owner's, or a new account's of `role`. */
    private fun signedIn(role: Role = Role.MEMBER): SignedIn {
        val person = if (role == Role.OWNER) owner else fixtures.person("account-${++counter}@example.com", role.wire)
        val token = fixtures.session(person.id, createdAt = harness.clock.instant())
        return SignedIn(person, token, fixtures.sessionCookie(token))
    }

    private fun delete(cookie: String?, body: Any? = CONFIRM, origin: String? = harness.origin, ip: String? = harness.nextIp(), userAgent: String? = null) =
        harness.post(DELETE, body, cookie = cookie, origin = origin, ip = ip, userAgent = userAgent)

    private fun name(cookie: String?, body: Any?, origin: String? = harness.origin, ip: String? = harness.nextIp()) =
        harness.post(NAME, body, cookie = cookie, origin = origin, ip = ip)

    private fun names(first: Any?, last: Any?) = mapOf("firstName" to first, "lastName" to last)

    private fun me(cookie: String): Answer = harness.send("GET", "/api/me", null, mapOf("Cookie" to cookie))

    /** Every row that points at the user, in order, so two reads compare. */
    private fun rowsOf(userId: String): String = listOf("user" to "id", "session" to "userId", "account" to "userId", "twoFactor" to "userId").joinToString("\n") { (table, column) ->
        jdbc.sql("""select * from "$table" where "$column" = ? order by "id"""").param(userId)
            .query { r, _ -> (1..r.metaData.columnCount).joinToString("|") { "${r.getObject(it)}" } }.list().joinToString(";")
    }

    private fun count(table: String, column: String, value: String): Int =
        jdbc.sql("""select count(*) from "$table" where "$column" = ?""").param(value).query(Int::class.java).single()

    private fun storedNames(userId: String): Pair<String?, String?> =
        jdbc.sql("""select "firstName", "lastName" from "user" where "id" = ?""").param(userId).query { r, _ -> r.getString(1) to r.getString(2) }.single()

    private fun setNames(userId: String, first: String?, last: String?) {
        jdbc.sql("""update "user" set "firstName" = ?, "lastName" = ? where "id" = ?""").params(listOf(first, last, userId)).update()
    }

    /** Runs `work` while every `event` on "user" fails, as a database error would. */
    private fun <T> failingUser(event: String, work: () -> T): T {
        jdbc.sql("""create or replace function test_fail_user() returns trigger language plpgsql as 'begin raise exception ''test failure''; end'""").update()
        jdbc.sql("""create trigger test_fail_user before $event on "user" for each row execute function test_fail_user()""").update()
        try {
            return work()
        } finally {
            jdbc.sql("""drop trigger test_fail_user on "user"""").update()
        }
    }

    private fun shape(events: List<AuthEvent>) = events.map { listOf(it.path, it.status, it.code, it.account, it.kind) }

    @Test
    fun `a member and a premium account delete themselves - their rows and every session go, the cookies are cleared, and the email can be invited again`() {
        for (role in listOf(Role.MEMBER, Role.PREMIUM)) {
            val self = signedIn(role)
            val other = fixtures.session(self.id, createdAt = harness.clock.instant())
            val bystander = signedIn()
            val ownerSession = signedIn(Role.OWNER)
            val pending = harness.passwordStep(self.person)
            val book: InviteBook = harness.app.bean()
            assertThatThrownBy { book.create(TestEnv.OWNER_EMAIL, self.person.email, role, harness.clock.instant()) }
                .isInstanceOf(OwnerError::class.java).hasMessageStartingWith("An account already exists for ${self.person.email}")
            val verifications = jdbc.sql("""select count(*) from "verification"""").query(Int::class.java).single()
            val untouched = rowsOf(bystander.id) + rowsOf(owner.id)

            val answer = delete(self.cookie)
            assertThat(answer.status).`as`("$role").isEqualTo(200)
            assertThat(answer.text).isEqualTo("""{"success":true}""")
            assertThat(answer.header("content-type")).isEqualTo("application/json")
            assertThat(answer.header("cache-control")).isEqualTo("no-store")
            assertThat(answer.setCookies).containsExactly(
                "better-auth.session_token=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax",
                "better-auth.session_data=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax",
                "better-auth.dont_remember=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax",
            )
            // Postgres took the sessions, password and two-factor row with the user.
            assertThat(rowsOf(self.id)).isEqualTo("\n\n\n")
            for (cookie in listOf(self.cookie, fixtures.sessionCookie(other))) {
                assertThat(me(cookie).text).isEqualTo("""{"error":"Sign in to continue.","code":"signed_out"}""")
            }
            // A pending sign-in's rows stay until they end, and it can't finish.
            assertThat(jdbc.sql("""select count(*) from "verification"""").query(Int::class.java).single()).isEqualTo(verifications)
            val code = harness.post(SignInPaths.VERIFY_TOTP, mapOf("code" to TotpHelper.code(self.person.totpSecret, harness.clock.instant())), cookie = pending)
            assertThat(key(code)).isEqualTo("401 INVALID_TWO_FACTOR_COOKIE")
            assertThat(key(harness.post(SignInPaths.SIGN_IN, mapOf("email" to self.person.email, "password" to self.person.password))))
                .isEqualTo("401 INVALID_EMAIL_OR_PASSWORD")
            assertThat(me(bystander.cookie).status).isEqualTo(200)
            assertThat(me(ownerSession.cookie).status).isEqualTo(200)
            assertThat(rowsOf(bystander.id) + rowsOf(owner.id)).isEqualTo(untouched)
            assertThat(book.create(TestEnv.OWNER_EMAIL, self.person.email, role, harness.clock.instant()).email).isEqualTo(self.person.email)
        }
    }

    @Test
    fun `the owner can't delete itself here - 403, nothing of its changes, and the delete's own SQL refuses it too`() {
        val self = signedIn(Role.OWNER)
        val before = rowsOf(owner.id)
        val answer = delete(self.cookie)
        assertThat(answer.status).isEqualTo(403)
        assertThat(answer.text).isEqualTo("""{"message":"The owner account can't be deleted here.","code":"OWNER_CANNOT_DELETE"}""")
        assertThat(answer.setCookies).isEmpty()
        assertThat(rowsOf(owner.id)).isEqualTo(before)
        assertThat(me(self.cookie).status).isEqualTo(200)
        assertThat(mailer.sent).isEmpty()
        val sessionId = jdbc.sql("""select "id" from "session" where "token" = ?""").param(self.token).query(String::class.java).single()
        assertThat(harness.app.bean<OwnAccountRows>().delete(owner.id, sessionId)).isNull()
        assertThat(rowsOf(owner.id)).isEqualTo(before)
    }

    @Test
    fun `H1 the body names nothing but its fields - an id, another account's id or any other key is refused, as is any word but delete`() {
        val self = signedIn()
        val other = signedIn()
        val before = rowsOf(self.id) + rowsOf(other.id)
        for (extra in listOf("id" to other.id, "userId" to other.id, "email" to other.person.email, "role" to "member", "sessionId" to "x")) {
            for ((path, body) in listOf(DELETE to CONFIRM, NAME to names("Ada", "Lovelace"))) {
                val answer = harness.post(path, body + extra, cookie = self.cookie)
                assertThat(answer.status to answer.text).`as`("$path $extra")
                    .isEqualTo(400 to """{"message":"[body] Unrecognized key","code":"VALIDATION_ERROR"}""")
            }
        }
        val pattern = "[body.confirm] Invalid string: must match pattern /^delete$/"
        for ((sent, reason) in listOf<Pair<Any?, String>>(
            "Delete" to pattern, "DELETE" to pattern, " delete" to pattern, "delete " to pattern, "yes" to pattern, "" to pattern,
            null to "[body.confirm] Invalid input: expected string, received null",
            true to "[body.confirm] Invalid input: expected string, received boolean",
        )) {
            val answer = delete(self.cookie, mapOf("confirm" to sent))
            assertThat(answer.text).`as`("$sent").isEqualTo(JsonWriter.write(mapOf("message" to reason, "code" to "VALIDATION_ERROR")))
        }
        assertThat(delete(self.cookie, emptyMap<String, Any>()).text)
            .isEqualTo("""{"message":"[body.confirm] Invalid input: expected string, received undefined","code":"VALIDATION_ERROR"}""")
        assertThat(rowsOf(self.id) + rowsOf(other.id)).isEqualTo(before)
        assertThat(me(self.cookie).status).isEqualTo(200)
    }

    @Test
    fun `H5 a cross-site, origin-less, wrong-host or navigating request is refused before the session is read, and changes nothing`() {
        val self = signedIn()
        setNames(self.id, "Kept", "Name")
        val before = rowsOf(self.id)
        harness.app.database.reset()
        for ((path, body) in listOf(DELETE to CONFIRM, NAME to names("Changed", "Name"))) {
            for ((origin, code) in listOf(
                "https://evil.example" to "INVALID_ORIGIN",
                "${TestEnv.ORIGIN}/" to "INVALID_ORIGIN",
                "http://localhost:5174" to "INVALID_ORIGIN",
                "null" to "MISSING_OR_NULL_ORIGIN",
                null to "MISSING_OR_NULL_ORIGIN",
            )) {
                val answer = harness.post(path, body, cookie = self.cookie, origin = origin)
                assertThat(key(answer)).`as`("$path $origin").isEqualTo("403 $code")
                assertThat(answer.setCookies).isEmpty()
            }
            val json = JsonWriter.write(body).toByteArray()
            val navigation = harness.app.raw().request(
                "POST",
                SignInPaths.BASE + path,
                listOf("Host: 127.0.0.1", "Content-Type: application/json", "Cookie: ${self.cookie}", "Sec-Fetch-Site: cross-site", "Sec-Fetch-Mode: navigate"),
                json,
            )
            assertThat(key(navigation)).`as`(path).isEqualTo("403 CROSS_SITE_NAVIGATION_LOGIN_BLOCKED")
            val wrongHost = harness.app.raw().request(
                "POST",
                SignInPaths.BASE + path,
                listOf("Host: evil.example", "Content-Type: application/json", "Origin: ${TestEnv.ORIGIN}", "Cookie: ${self.cookie}"),
                json,
            )
            assertThat(key(wrongHost)).`as`(path).isEqualTo("403 INVALID_ORIGIN")
        }
        // The recording sink keeps the log away from the database, so nothing here reached it.
        assertThat(harness.app.database.connections).isZero()
        assertThat(rowsOf(self.id)).isEqualTo(before)
        assertThat(me(self.cookie).status).isEqualTo(200)
        // The delete's refusals are counted in the sign-in log, with no account; the name's aren't logged.
        assertThat(sink.events.map { it.path }.toSet()).containsExactly(DELETE_LOGGED)
        assertThat(sink.events).hasSize(7).allMatch { it.account == null && it.kind == EventKind.COUNTED && it.status == 403 }
    }

    @Test
    fun `H15 without a validly signed session cookie both routes are signed out with no database call and no log row`() {
        val self = signedIn()
        val forged = "better-auth.session_token=${CookieSigner("another secret of the same kind, made up!").sign(self.token)}"
        harness.app.database.reset()
        for (cookie in listOf(null, "theme=dark", "better-auth.session_token=${self.token}", "better-auth.session_token=${self.token}.${"A".repeat(43)}=", forged)) {
            for (answer in listOf(delete(cookie), name(cookie, names("Ada", "Lovelace")))) {
                assertThat(answer.status).`as`("$cookie").isEqualTo(401)
                assertThat(answer.text).isEqualTo("""{"error":"Sign in to continue.","code":"signed_out"}""")
                assertThat(answer.setCookies).isEmpty()
            }
        }
        assertThat(harness.app.database.connections).isZero()
        assertThat(sink.events).isEmpty()
        // A signed cookie whose session doesn't exist is read, and the delete counts it.
        val gone = fixtures.sessionCookie(fixtures.random.id())
        assertThat(delete(gone).text).isEqualTo("""{"error":"Sign in to continue.","code":"signed_out"}""")
        assertThat(name(gone, names("Ada", "Lovelace")).status).isEqualTo(401)
        assertThat(harness.app.database.connections).isPositive()
        assertThat(shape(sink.events)).containsExactly(listOf(DELETE_LOGGED, 401, "signed_out", null, EventKind.COUNTED))
        assertThat(rowsOf(self.id)).isNotEqualTo("\n\n\n")
    }

    @Test
    fun `the account check's other refusals - no code yet, a role that doesn't fit the email, a failed session read - answer in its shape on both routes and change nothing`() {
        val unverified = fixtures.person("account-${++counter}@example.com")
        val pending = fixtures.sessionCookie(fixtures.session(unverified.id, twoFactorVerified = false, createdAt = harness.clock.instant()))
        val ownerSession = signedIn(Role.OWNER)
        val live = signedIn()
        val twoFactor = """{"error":"Two-factor sign-in is required.","code":"two_factor_required"}"""
        val notAllowed = """{"error":"This account is not allowed here.","code":"not_allowed"}"""
        // AUTH_OWNER_EMAIL moved on: the old owner row and a member on that email both fail roleOf, with every constraint kept.
        jdbc.sql("""update "user" set "email" = 'former-owner@example.com' where "id" = ?""").param(owner.id).update()
        try {
            val squatter = fixtures.person(TestEnv.OWNER_EMAIL)
            val squatterCookie = fixtures.sessionCookie(fixtures.session(squatter.id, createdAt = harness.clock.instant()))
            val cases = listOf(
                Refusal("no code yet", unverified.id, pending, 403, twoFactor),
                Refusal("the old owner", owner.id, ownerSession.cookie, 403, notAllowed),
                Refusal("a member on the owner email", squatter.id, squatterCookie, 403, notAllowed),
                Refusal("a failed read", live.id, live.cookie, 503, """{"error":"Sign-in is temporarily unavailable.","code":"unavailable"}""", failing = true),
            )
            val before = cases.map { rowsOf(it.userId) }
            val keys = harness.rateLimitKeys()
            for (case in cases) {
                harness.app.database.failing = case.failing
                val answers = try {
                    listOf(DELETE to delete(case.cookie), NAME to name(case.cookie, names("Changed", "Name")))
                } finally {
                    harness.app.database.failing = false
                }
                for ((path, answer) in answers) {
                    assertThat(answer.status to answer.text).`as`("$path ${case.label}").isEqualTo(case.status to case.body)
                    assertThat(answer.setCookies).`as`("$path ${case.label}").isEmpty()
                }
            }
            assertThat(cases.map { rowsOf(it.userId) }).isEqualTo(before)
            // Refused before the per-IP limit, so nothing is counted.
            assertThat(harness.rateLimitKeys()).isEqualTo(keys)
        } finally {
            jdbc.sql("""delete from "user" where "email" = ? and "id" <> ?""").params(TestEnv.OWNER_EMAIL, owner.id).update()
            jdbc.sql("""update "user" set "email" = ? where "id" = ?""").params(TestEnv.OWNER_EMAIL, owner.id).update()
        }
        assertThat(mailer.sent).isEmpty()
        // The check named no account, so the delete's counted rows have none.
        assertThat(shape(sink.events)).containsExactly(
            listOf(DELETE_LOGGED, 403, "two_factor_required", null, EventKind.COUNTED),
            listOf(DELETE_LOGGED, 403, "not_allowed", null, EventKind.COUNTED),
            listOf(DELETE_LOGGED, 403, "not_allowed", null, EventKind.COUNTED),
            listOf(DELETE_LOGGED, 503, "unavailable", null, EventKind.COUNTED),
        )
    }

    @Test
    fun `a database failure answers 503 - the delete keeps the account and session and clears no cookie, the name stays, and no log line has an email or a name`() {
        val self = signedIn(Role.PREMIUM)
        setNames(self.id, "Quintessa", "Marlowe")
        val before = rowsOf(self.id)
        LogCapture().use { logs ->
            val deleted = failingUser("delete") { delete(self.cookie) }
            assertThat(deleted.status).isEqualTo(503)
            assertThat(deleted.text).isEqualTo("""{"message":"Deleting the account failed. Try again.","code":"DELETE_FAILED"}""")
            assertThat(deleted.setCookies).isEmpty()
            // The per-IP limit's row failing is the same failure.
            harness.jdbc.sql("""alter table "rateLimit" add constraint "test_fail_limit" check (false) not valid""").update()
            try {
                assertThat(key(delete(self.cookie))).isEqualTo("503 DELETE_FAILED")
                assertThat(key(name(self.cookie, names("Other", "Name")))).isEqualTo("503 SAVE_FAILED")
            } finally {
                harness.jdbc.sql("""alter table "rateLimit" drop constraint "test_fail_limit"""").update()
            }
            assertThat(rowsOf(self.id)).isEqualTo(before)
            val named = failingUser("update") { name(self.cookie, names("Ignatius", "Fairweather")) }
            assertThat(named.status).isEqualTo(503)
            assertThat(named.text).isEqualTo("""{"message":"Saving failed. Try again.","code":"SAVE_FAILED"}""")
            assertThat(storedNames(self.id)).isEqualTo("Quintessa" to "Marlowe")
            assertThat(rowsOf(self.id)).isEqualTo(before)
            assertThat(me(self.cookie).text).contains(""""firstName":"Quintessa","lastName":"Marlowe"""")
            val failures = logs.lines.filter { it.startsWith("Deleting the account failed.") || it.startsWith("Saving the name failed.") }
            assertThat(failures).hasSize(4).allMatch { self.id in it }
            val personal = listOf(self.person.email, "Quintessa", "Marlowe", "Other", "Ignatius", "Fairweather")
            assertThat(SecretScan.inLogs(logs.lines, personal + self.token, SecretScan.storedForms(jdbc))).isEmpty()
        }
        assertThat(shape(sink.events)).containsExactly(
            listOf(DELETE_LOGGED, 503, "DELETE_FAILED", Role.PREMIUM, EventKind.COUNTED),
            listOf(DELETE_LOGGED, 503, "DELETE_FAILED", Role.PREMIUM, EventKind.COUNTED),
        )
        assertThat(mailer.sent).isEmpty()
        assertThat(delete(self.cookie).status).isEqualTo(200)
    }

    @Test
    fun `a session or account that ends between the check and the write changes nothing more and is signed out`() {
        val self = signedIn()
        setNames(self.id, "Before", "Hook")
        hooked.beforeWrite = { jdbc.sql("""delete from "session" where "token" = ?""").param(self.token).update() }
        assertThat(name(self.cookie, names("After", "Hook")).text).isEqualTo("""{"error":"Sign in to continue.","code":"signed_out"}""")
        assertThat(storedNames(self.id)).isEqualTo("Before" to "Hook")

        val token = fixtures.session(self.id, createdAt = harness.clock.instant())
        val again = fixtures.sessionCookie(token)
        hooked.beforeWrite = { jdbc.sql("""delete from "session" where "token" = ?""").param(token).update() }
        val answer = delete(again)
        assertThat(answer.text).isEqualTo("""{"error":"Sign in to continue.","code":"signed_out"}""")
        assertThat(answer.setCookies).isEmpty()
        assertThat(count("user", "id", self.id)).isEqualTo(1)
        assertThat(shape(sink.events)).containsExactly(listOf(DELETE_LOGGED, 401, "signed_out", Role.MEMBER, EventKind.COUNTED))
        assertThat(mailer.sent).isEmpty()

        // Gone altogether, by the owner's SQL.
        val last = signedIn()
        hooked.beforeWrite = { jdbc.sql("""delete from "user" where "id" = ?""").param(last.id).update() }
        assertThat(key(name(last.cookie, names("Too", "Late")))).isEqualTo("401 signed_out")
    }

    @Test
    fun `the owner and a member set their names, stored as the contact form's rule leaves them, and api me shows them`() {
        val ownerSession = signedIn(Role.OWNER)
        val member = signedIn()
        val bystander = signedIn()
        val untouched = rowsOf(bystander.id)
        assertThat(me(member.cookie).text).startsWith("""{"email":"${member.person.email}","role":"member","firstName":null,"lastName":null,"menu":[""")
        harness.clock.advance(Duration.ofSeconds(7))
        val at = harness.clock.instant()
        for ((session, sent, stored) in listOf(
            Triple(ownerSession, names("  Grace\u00a0", "Hopper"), "Grace" to "Hopper"),
            Triple(member, names("Zoe\u0308", "O\u2019Brien\u2013Smith"), "Zo\u00eb" to "O'Brien-Smith"),
        )) {
            val answer = name(session.cookie, sent)
            assertThat(answer.status).isEqualTo(200)
            assertThat(answer.text).isEqualTo(JsonWriter.write(mapOf("firstName" to stored.first, "lastName" to stored.second)))
            assertThat(answer.header("content-type")).isEqualTo("application/json")
            assertThat(answer.setCookies).isEmpty()
            assertThat(storedNames(session.id)).isEqualTo(stored)
            val updatedAt = jdbc.sql("""select "updatedAt" from "user" where "id" = ?""").param(session.id).query(java.sql.Timestamp::class.java).single().toInstant()
            assertThat(updatedAt).isEqualTo(at)
        }
        val role = jdbc.sql("""select "name" || '/' || "role" from "user" where "id" = ?""").param(owner.id).query(String::class.java).single()
        assertThat(role).isEqualTo("Owner/owner")
        val sandbox = mapOf("href" to "/sandbox", "label" to "Sandbox", "description" to "A starter page for experiments.")
        assertThat(me(member.cookie).text).isEqualTo(
            JsonWriter.write(
                linkedMapOf("email" to member.person.email, "role" to "member", "firstName" to "Zo\u00eb", "lastName" to "O'Brien-Smith", "menu" to listOf(sandbox)),
            ),
        )
        assertThat(me(ownerSession.cookie).text).startsWith("""{"email":"${TestEnv.OWNER_EMAIL}","role":"owner","firstName":"Grace","lastName":"Hopper","menu":""")
        assertThat(name(member.cookie, names("Zo\u00eb", "Again")).status).isEqualTo(200)
        assertThat(storedNames(member.id)).isEqualTo("Zo\u00eb" to "Again")
        assertThat(rowsOf(bystander.id)).isEqualTo(untouched)
        // Names aren't sign-in events.
        assertThat(sink.events).isEmpty()
    }

    @Test
    fun `names are refused by the contact form's rule, naming the field but never the value, before any database call`() {
        val self = signedIn()
        setNames(self.id, "Kept", "Name")
        harness.app.database.reset()
        for (field in listOf("firstName", "lastName")) {
            for ((value, reason) in listOf<Pair<Any?, String>>(
                MISSING to "Invalid input: expected string, received undefined",
                null to "Invalid input: expected string, received null",
                7 to "Invalid input: expected string, received number",
                "" to PersonName.EMPTY_REASON,
                "  \u00a0 " to PersonName.EMPTY_REASON,
                "\uae40\uc9c0\uc218" to PersonName.FORMAT_REASON,
                "\u0418\u0432\u0430\u043d" to PersonName.FORMAT_REASON,
                "Kelvin\u212a" to PersonName.FORMAT_REASON,
                "Zero\u200bwidth" to PersonName.FORMAT_REASON,
                "Emoji \ud83e\ude90" to PersonName.FORMAT_REASON,
                "x".repeat(101) to "Too big: expected string to have <=100 characters",
                "x".repeat(PersonName.CAP + 1) to "Too big: expected string to have <=1024 characters",
            )) {
                val body = names("Ada", "Lovelace").let { if (value === MISSING) it - field else it + (field to value) }
                val answer = name(self.cookie, body)
                assertThat(answer.text).`as`("$field $value").isEqualTo(JsonWriter.write(mapOf("message" to "[body.$field] $reason", "code" to "VALIDATION_ERROR")))
            }
        }
        assertThat(harness.app.database.connections).isZero()
        assertThat(storedNames(self.id)).isEqualTo("Kept" to "Name")
        // The length is counted after NFC, so a mark NFC folds in costs nothing.
        assertThat(name(self.cookie, names("e\u0301".repeat(100), "x".repeat(100))).status).isEqualTo(200)
        assertThat(storedNames(self.id)).isEqualTo("\u00e9".repeat(100) to "x".repeat(100))
    }

    @Test
    fun `the delete's log rows - its own row for a deletion, counted rows with the role for the rest - and none for the name`() {
        val member = signedIn()
        val premium = signedIn(Role.PREMIUM)
        val ownerSession = signedIn(Role.OWNER)
        name(member.cookie, names("Ada", "Lovelace"))
        delete(member.cookie, origin = "https://evil.example")
        delete(member.cookie, mapOf("confirm" to "yes"))
        delete(ownerSession.cookie)
        delete(ownerSession.cookie, ip = "198.51.100.99")
        assertThat(delete(member.cookie, ip = "198.51.100.7", userAgent = "phone").status).isEqualTo(200)
        delete(member.cookie)
        assertThat(delete(premium.cookie).status).isEqualTo(200)
        assertThat(shape(sink.events)).containsExactly(
            listOf(DELETE_LOGGED, 403, "INVALID_ORIGIN", null, EventKind.COUNTED),
            listOf(DELETE_LOGGED, 400, "VALIDATION_ERROR", null, EventKind.COUNTED),
            listOf(DELETE_LOGGED, 403, "OWNER_CANNOT_DELETE", Role.OWNER, EventKind.COUNTED),
            listOf(DELETE_LOGGED, 403, "OWNER_CANNOT_DELETE", Role.OWNER, EventKind.COUNTED),
            listOf(DELETE_LOGGED, 200, null, Role.MEMBER, EventKind.OWN),
            listOf(DELETE_LOGGED, 401, "signed_out", null, EventKind.COUNTED),
            listOf(DELETE_LOGGED, 200, null, Role.PREMIUM, EventKind.OWN),
        )
        val own = sink.events[4]
        assertThat(listOf(own.ip, own.userAgent, own.at)).containsExactly("198.51.100.7", "phone", harness.clock.instant())
        assertThat(harness.rateLimitKeys()).contains("198.51.100.7|/account/delete")
    }

    @Test
    fun `each deletion logs one warning with the account's id and role, a refused one logs none, and none mails the owner`() {
        val member = signedIn()
        setNames(member.id, "Grace", "Hopper")
        val premium = signedIn(Role.PREMIUM)
        setNames(premium.id, "Quintessa", "Marlowe")
        val ownerSession = signedIn(Role.OWNER)
        val failing = signedIn()
        val ended = signedIn()
        val personal = listOf(member, premium, ownerSession, failing, ended).map { it.person.email } + listOf("Grace", "Hopper", "Quintessa", "Marlowe")
        LogCapture().use { logs ->
            assertThat(key(delete(ownerSession.cookie))).isEqualTo("403 OWNER_CANNOT_DELETE")
            assertThat(key(delete(member.cookie, mapOf("confirm" to "yes")))).isEqualTo("400 VALIDATION_ERROR")
            assertThat(key(delete(null))).isEqualTo("401 signed_out")
            assertThat(key(delete(fixtures.sessionCookie(fixtures.random.id())))).isEqualTo("401 signed_out")
            hooked.beforeWrite = { jdbc.sql("""delete from "session" where "token" = ?""").param(ended.token).update() }
            assertThat(key(delete(ended.cookie))).isEqualTo("401 signed_out")
            assertThat(key(failingUser("delete") { delete(failing.cookie) })).isEqualTo("503 DELETE_FAILED")
            assertThat(logs.warnings).isEmpty()

            assertThat(delete(member.cookie).status).isEqualTo(200)
            assertThat(delete(premium.cookie).status).isEqualTo(200)
            assertThat(key(delete(member.cookie))).isEqualTo("401 signed_out")
            assertThat(logs.warnings).containsExactly(
                "Account deleted in Settings. ${member.id} (member)",
                "Account deleted in Settings. ${premium.id} (premium)",
            )
            assertThat(SecretScan.inLogs(logs.lines, personal)).isEmpty()
        }
        assertThat(mailer.sent).isEmpty()
    }

    @Test
    fun `each route takes 100 requests in 10 s from one client, counted per route, after the session check`() {
        val self = signedIn()
        val ip = "203.0.113.60"
        val statuses = (1..101).map { name(self.cookie, names("Ada", "Lovelace"), ip = ip).status }
        assertThat(statuses.take(100)).containsOnly(200)
        val refused = name(self.cookie, names("Ada", "Lovelace"), ip = ip)
        assertThat(refused.status).isEqualTo(429)
        assertThat(refused.text).isEqualTo("""{"message":"Too many requests. Please try again later."}""")
        assertThat(refused.header("x-retry-after")).isNotNull()
        assertThat(statuses.last()).isEqualTo(429)
        // The delete's count is its own.
        assertThat(delete(self.cookie, ip = ip).status).isEqualTo(200)
        // Signed out, nothing is counted.
        val keys = harness.rateLimitKeys()
        assertThat(delete(null, ip = "203.0.113.61").status).isEqualTo(401)
        assertThat(harness.rateLimitKeys()).isEqualTo(keys)
    }

    @Test
    fun `the delete's own limit comes before the owner refusal - 100 refusals in 10 s from one client count, and the 101st is limited with the owner's role`() {
        val self = signedIn(Role.OWNER)
        val before = rowsOf(owner.id)
        val ip = "203.0.113.62"
        assertThat((1..100).map { key(delete(self.cookie, ip = ip)) }).containsOnly("403 OWNER_CANNOT_DELETE")
        val limited = delete(self.cookie, ip = ip)
        assertThat(limited.status).isEqualTo(429)
        assertThat(limited.text).isEqualTo("""{"message":"Too many requests. Please try again later."}""")
        assertThat(limited.header("x-retry-after")).isEqualTo("10")
        assertThat(limited.setCookies).isEmpty()
        assertThat(rowsOf(owner.id)).isEqualTo(before)
        assertThat(mailer.sent).isEmpty()
        val refused = listOf(DELETE_LOGGED, 403, "OWNER_CANNOT_DELETE", Role.OWNER, EventKind.COUNTED)
        assertThat(shape(sink.events)).containsExactlyElementsOf(List(100) { refused } + listOf(listOf(DELETE_LOGGED, 429, null, Role.OWNER, EventKind.COUNTED)))
    }

    companion object {
        const val NAME = "/account/name"
        const val DELETE = "/account/delete"
        const val DELETE_LOGGED = "/account/delete"
        val CONFIRM = mapOf("confirm" to "delete")
        private val MISSING = Any()
    }
}
