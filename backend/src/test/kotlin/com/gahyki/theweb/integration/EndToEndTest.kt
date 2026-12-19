package com.gahyki.theweb.integration

import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.crypto.Totp
import com.gahyki.theweb.invites.InviteBook
import com.gahyki.theweb.json.JsonBool
import com.gahyki.theweb.support.Fixtures
import com.gahyki.theweb.support.LogCapture
import com.gahyki.theweb.support.MutableClock
import com.gahyki.theweb.support.SecretScan
import com.gahyki.theweb.support.TestApp
import com.gahyki.theweb.support.TestDatabase
import com.gahyki.theweb.support.TestEnv
import com.gahyki.theweb.support.TotpHelper
import com.gahyki.theweb.support.TotpHelper.codeAt
import com.gahyki.theweb.support.WithOpenBudgets
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.BeforeAll
import org.junit.jupiter.api.MethodOrderer
import org.junit.jupiter.api.Order
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestInstance
import org.junit.jupiter.api.TestMethodOrder
import java.time.Duration

/**
 * The sections together, over HTTP, with the real sign-in log, invite store and gate: what a
 * member and the owner go through, and what the rows and logs hold afterwards.
 */
@TestInstance(TestInstance.Lifecycle.PER_CLASS)
@TestMethodOrder(MethodOrderer.OrderAnnotation::class)
class EndToEndTest {
    private lateinit var database: TestDatabase
    private lateinit var app: TestApp
    private lateinit var logs: LogCapture
    private lateinit var clock: MutableClock
    private lateinit var fixtures: Fixtures
    private lateinit var owner: Fixtures.Person
    private val secrets = ArrayList<String>()
    private var memberPassword = ""
    private var memberTotp = ""

    /** Not secrets, but never in a log line either. */
    private val personal = arrayListOf("member@example.com", "Augusta", "Byron-King")

    @BeforeAll
    fun start() {
        database = TestDatabase.fresh()
        app = TestApp.start(TestEnv.signIn(database, mapOf("TRUST_PROXY_HOPS" to "1")), WithGateFiles::class.java, WithOpenBudgets::class.java)
        // After the start: Spring sets logging up again as it starts.
        logs = LogCapture()
        clock = app.bean()
        fixtures = Fixtures(database.jdbc)
        owner = fixtures.owner()
        secrets += listOf(owner.password, owner.totpSecret) + owner.backupCodes
    }

    @AfterAll
    fun stop() {
        app.close()
        logs.close()
        database.close()
    }

    private val step: Long get() = Totp.step(clock.millis())

    private fun signIn(visitor: Visitor, email: String, password: String) {
        val answer = visitor.post("/api/auth/sign-in/email", mapOf("email" to email, "password" to password))
        assertThat(answer.status).`as`(answer.text).isEqualTo(200)
        assertThat(answer.obj()["twoFactorRedirect"]).isEqualTo(JsonBool(true))
    }

    @Test
    @Order(1)
    fun `a member registers, then signs in with the next TOTP code and with each backup code once`() {
        val invite = app.bean<InviteBook>().create(TestEnv.OWNER_EMAIL, "member@example.com", Role.MEMBER, clock.instant())
        val password = "a member's long passphrase"
        secrets += listOf(invite.token, password)
        val visitor = Visitor(app.client())
        assertThat(visitor.post("/api/auth/register/check", mapOf("token" to invite.token)).text("email")).isEqualTo("member@example.com")
        val names = mapOf("firstName" to "Augusta", "lastName" to "Byron-King")
        val totpURI = visitor.post("/api/auth/register/start", mapOf("token" to invite.token) + names).text("totpURI")
        val registrationCode = codeAt(totpURI, step)
        val finished = visitor.post("/api/auth/register/finish", mapOf("token" to invite.token, "password" to password, "code" to registrationCode) + names)
        assertThat(finished.status).`as`(finished.text).isEqualTo(200)
        val backupCodes = finished.texts("backupCodes")
        assertThat(backupCodes).hasSize(10)
        secrets += backupCodes + totpURI.substringAfter("secret=").substringBefore('&')

        // H12: the code that finished registration counts as used.
        signIn(visitor, "member@example.com", password)
        val reused = visitor.post("/api/auth/two-factor/verify-totp", mapOf("code" to registrationCode))
        assertThat(reused.status).isEqualTo(401)
        assertThat(reused.text("code")).isEqualTo("INVALID_CODE")
        val next = visitor.post("/api/auth/two-factor/verify-totp", mapOf("code" to codeAt(totpURI, step + 1)))
        assertThat(next.status).`as`(next.text).isEqualTo(200)
        assertThat(visitor.get("/api/me").text("role")).isEqualTo("member")
        assertThat(visitor.get("/api/me").text("firstName") to visitor.get("/api/me").text("lastName")).isEqualTo("Augusta" to "Byron-King")
        assertThat(visitor.post("/api/auth/sign-out", emptyMap<String, Any?>()).status).isEqualTo(200)
        assertThat(visitor.get("/api/me").status).isEqualTo(401)

        signIn(visitor, "member@example.com", password)
        val backup = visitor.post("/api/auth/two-factor/verify-backup-code", mapOf("code" to backupCodes[0]))
        assertThat(backup.status).`as`(backup.text).isEqualTo(200)
        assertThat(visitor.get("/api/me").status).isEqualTo(200)
        visitor.post("/api/auth/sign-out", emptyMap<String, Any?>())

        signIn(visitor, "member@example.com", password)
        val again = visitor.post("/api/auth/two-factor/verify-backup-code", mapOf("code" to backupCodes[0]))
        assertThat(again.status).isEqualTo(401)
        assertThat(again.text("code")).isEqualTo("INVALID_BACKUP_CODE")
        assertThat(visitor.post("/api/auth/two-factor/verify-backup-code", mapOf("code" to backupCodes[1])).status).isEqualTo(200)
        assertThat(visitor.get("/api/me").text("email")).isEqualTo("member@example.com")
        memberPassword = password
        memberTotp = totpURI
    }

    @Test
    @Order(2)
    fun `the gate sends a pending sign-in to the sign-in page, opens with password and code, and closes again on sign-out`() {
        val visitor = Visitor(app.client())
        signIn(visitor, owner.email, owner.password)
        for (path in listOf("/", "/sandbox")) {
            val pending = visitor.get(path)
            assertThat(pending.status).`as`(path).isEqualTo(302)
            assertThat(pending.header("location")).isEqualTo("/sign-in")
        }
        val verified = visitor.post("/api/auth/two-factor/verify-totp", mapOf("code" to TotpHelper.code(owner.totpSecret, step)))
        assertThat(verified.status).`as`(verified.text).isEqualTo(200)
        val landing = visitor.get("/")
        assertThat(landing.status).isEqualTo(200)
        assertThat(landing.text).isEqualTo(GateFiles.LANDING)
        assertThat(landing.header("cache-control")).isEqualTo("no-store")
        assertThat(visitor.get("/sandbox").text).isEqualTo(GateFiles.SANDBOX)
        assertThat(visitor.get("/sandbox-assets/index-a1.js").status).isEqualTo(200)

        assertThat(visitor.post("/api/auth/sign-out", emptyMap<String, Any?>()).status).isEqualTo(200)
        for (path in listOf("/", "/sandbox")) {
            assertThat(visitor.get(path).status).`as`(path).isEqualTo(302)
        }
    }

    @Test
    @Order(3)
    fun `the member renames itself, then deletes itself - the gate closes, the password no longer signs in, and the log keeps its own row`() {
        val visitor = Visitor(app.client())
        signIn(visitor, "member@example.com", memberPassword)
        // Past the step the member's last code used.
        clock.advance(Duration.ofSeconds(60))
        assertThat(visitor.post("/api/auth/two-factor/verify-totp", mapOf("code" to codeAt(memberTotp, step))).status).isEqualTo(200)
        val renamed = visitor.post("/api/auth/account/name", mapOf("firstName" to " Ada\u00a0Augusta ", "lastName" to "Byron-King"))
        assertThat(renamed.text).isEqualTo("""{"firstName":"Ada Augusta","lastName":"Byron-King"}""")
        personal += "Ada Augusta"
        assertThat(visitor.get("/api/me").text("firstName")).isEqualTo("Ada Augusta")
        assertThat(visitor.get("/sandbox").status).isEqualTo(200)

        val deleted = visitor.post("/api/auth/account/delete", mapOf("confirm" to "delete"), userAgent = "a phone")
        assertThat(deleted.status).`as`(deleted.text).isEqualTo(200)
        assertThat(visitor.get("/api/me").status).isEqualTo(401)
        assertThat(visitor.get("/sandbox").status).isEqualTo(302)
        assertThat(visitor.post("/api/auth/sign-in/email", mapOf("email" to "member@example.com", "password" to memberPassword)).text("code"))
            .isEqualTo("INVALID_EMAIL_OR_PASSWORD")
        assertThat(database.jdbc.sql("""select count(*) from "user" where "email" = 'member@example.com'""").query(Int::class.java).single()).isZero()
        val row = database.jdbc.sql("""select "status", "code", "account", "bucket", "userAgent" from "authEvent" where "path" = '/account/delete'""")
            .query { r, _ -> listOf(r.getInt(1), r.getString(2), r.getString(3), r.getString(4), r.getString(5)) }.single()
        assertThat(row).containsExactly(200, null, "member", null, "a phone")
        // The owner is still in.
        val ownerVisitor = Visitor(app.client())
        signIn(ownerVisitor, owner.email, owner.password)
        clock.advance(Duration.ofSeconds(30))
        assertThat(ownerVisitor.post("/api/auth/two-factor/verify-totp", mapOf("code" to TotpHelper.code(owner.totpSecret, step))).status).isEqualTo(200)
        assertThat(ownerVisitor.get("/api/me").text("role")).isEqualTo("owner")
    }

    @Test
    @Order(4)
    fun `no secret, and no stored form of one, reaches a row it shouldn't or any log line`() {
        clock.advance(Duration.ofMinutes(1))
        val rowsHolding = SecretScan.inRows(database.jdbc, secrets)
        assertThat(rowsHolding).isEmpty()
        assertThat(SecretScan.inLogs(logs.lines, secrets, SecretScan.storedForms(database.jdbc))).isEmpty()
        assertThat(SecretScan.inLogs(logs.lines, personal)).isEmpty()
        val tokens = database.jdbc.sql("""select "token" from "session"""").query(String::class.java).list().filterNotNull()
        assertThat(tokens).isNotEmpty()
        assertThat(logs.lines.filter { line -> tokens.any { it in line } }).isEmpty()
        assertThat(database.jdbc.sql("""select count(*) from "authEvent"""").query(Int::class.java).single()).isGreaterThan(0)
    }
}
