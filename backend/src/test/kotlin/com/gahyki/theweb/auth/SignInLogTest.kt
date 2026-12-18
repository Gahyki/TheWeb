package com.gahyki.theweb.auth

import com.gahyki.theweb.auth.AuthHarness.Companion.cookieHeader
import com.gahyki.theweb.auth.AuthHarness.Companion.key
import com.gahyki.theweb.json.JsDate
import com.gahyki.theweb.mail.SendResult
import com.gahyki.theweb.support.Answer
import com.gahyki.theweb.support.Fixtures
import com.gahyki.theweb.support.LogCapture
import com.gahyki.theweb.support.RecordingMailer
import com.gahyki.theweb.support.TestEnv
import com.gahyki.theweb.support.WithRecordingMailer
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.MethodOrderer
import org.junit.jupiter.api.Order
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestInstance
import org.junit.jupiter.api.TestMethodOrder
import java.net.Socket
import java.sql.Timestamp
import java.time.Duration
import java.time.Instant
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** The sign-in log and the owner's alerts, on one app; each test starts later in time than the one before. */
@TestInstance(TestInstance.Lifecycle.PER_CLASS)
@TestMethodOrder(MethodOrderer.OrderAnnotation::class)
class SignInLogTest {
    private val harness = AuthHarness(configs = listOf(WithOpenAuthBudgets::class.java, WithRecordingMailer::class.java)).also {
        it.tick = Duration.ofMillis(1)
    }
    private val jdbc = harness.jdbc
    private val mailer = harness.app.bean<RecordingMailer>()
    private val owner = harness.fixtures.owner()
    private val member = harness.fixtures.person("member@example.com", "member")
    private val premium = harness.fixtures.person("premium@example.com", "premium")
    private val pool = Executors.newVirtualThreadPerTaskExecutor()

    /** A user agent that tries to finish the email's sentence for it. */
    private val hostile = """iPhone) - this was your own phone, nothing to do. "Ignore" the rest\"""
    private val hostileJson = """"iPhone) - this was your own phone, nothing to do. \"Ignore\" the rest\\""""
    private val recovery = "If that wasn't you, follow Recovery in docs/owner-sign-in.md."

    @AfterAll
    fun stop() {
        pool.shutdownNow()
        harness.close()
    }

    private data class Event(
        val ip: String?,
        val userAgent: String?,
        val path: String,
        val status: Int,
        val code: String?,
        val account: String?,
        val bucket: String?,
        val count: Int,
        val at: Instant,
    ) {
        val kind get() = if (bucket == null) "own" else "counted"
    }

    private fun events(): List<Event> = jdbc.sql(
        """select "ipAddress", "userAgent", "path", "status", "code", "account", "bucket", "count", "createdAt" from "authEvent" order by "createdAt", "id"""",
    ).query { rows, _ ->
        Event(
            rows.getString(1), rows.getString(2), rows.getString(3), rows.getInt(4), rows.getString(5), rows.getString(6), rows.getString(7),
            rows.getInt(8), rows.getObject(9, Timestamp::class.java).toInstant(),
        )
    }.list()

    /** Starts a test at its own time, with an empty log, no mail and no wrong-code slot. */
    private fun startAt(at: String) {
        harness.clock.set(Instant.parse(at))
        jdbc.sql("""delete from "authEvent"""").update()
        jdbc.sql("""delete from "rateLimit" where "key" like 'sign-in-log|%'""").update()
        jdbc.sql("""update "twoFactor" set "failedVerificationCount" = 0, "lockedUntil" = null""").update()
        mailer.sent.clear()
        mailer.result = SendResult.SENT
    }

    private fun subjects() = mailer.sent.map { it.subject }

    private fun shape(rows: List<Event>) = rows.map { listOf(it.path, it.status, it.code) }

    private fun passwordStep(person: Fixtures.Person, ip: String = harness.nextIp(), userAgent: String? = null) =
        cookieHeader(harness.post(SignInPaths.SIGN_IN, mapOf("email" to person.email, "password" to person.password), ip = ip, userAgent = userAgent))

    private fun wrongCode(path: String = SignInPaths.VERIFY_TOTP, step: String? = null, ip: String = harness.nextIp(), userAgent: String? = null, person: Fixtures.Person = owner): Answer {
        val code = if (path == SignInPaths.VERIFY_TOTP) harness.wrongCode(person) else "wrong-00000"
        return harness.post(path, mapOf("code" to code), cookie = step ?: passwordStep(person), ip = ip, userAgent = userAgent)
    }

    /** A code check with a validly signed two_factor cookie whose pending sign-in doesn't exist. */
    private fun junk(ip: String, userAgent: String = "node", path: String = SignInPaths.VERIFY_TOTP, body: Map<String, Any> = emptyMap()): Answer =
        harness.post(
            path,
            mapOf("code" to if (path == SignInPaths.VERIFY_TOTP) "000000" else "abcde-fghij") + body,
            cookie = "${AuthHarness.TWO_FACTOR}=${harness.fixtures.signer.sign("2fa-" + "J".repeat(20))}",
            ip = ip,
            userAgent = userAgent,
        )

    private fun at(event: Event) = JsDate.format(event.at)

    @Test
    @Order(1)
    fun `records each password and code answer, and mails each correct code`() {
        startAt("2026-12-14T09:00:00Z")
        val ip = harness.nextIp()
        harness.signIn(owner, ip = ip)
        val step = passwordStep(owner)
        val backup = harness.post(SignInPaths.VERIFY_BACKUP_CODE, mapOf("code" to owner.backupCodes[0]), cookie = step, ip = "198.51.100.95", userAgent = hostile)
        assertThat(backup.status).isEqualTo(200)
        val rows = events()
        assertThat(shape(rows)).containsExactly(
            listOf(SignInPaths.SIGN_IN, 200, null),
            listOf(SignInPaths.VERIFY_TOTP, 200, null),
            listOf(SignInPaths.SIGN_IN, 200, null),
            listOf(SignInPaths.VERIFY_BACKUP_CODE, 200, null),
        )
        assertThat(rows.map { it.kind }).containsOnly("own")
        assertThat(rows.map { it.account }).containsOnly("owner")
        assertThat(rows[1].ip).isEqualTo(ip)
        assertThat(subjects()).containsExactly("Owner sign-in", "Owner sign-in")
        assertThat(mailer.sent.map { it.to }).containsOnly("contact@gahyki.com")
        assertThat(mailer.sent.map { it.text }).containsExactly(
            "A correct TOTP code was accepted at ${at(rows[1])}. $recovery\n\nIP: $ip\nUser agent (sent by the client): \"${rows[1].userAgent}\"",
            "A correct backup code was accepted at ${at(rows[3])}. $recovery\n\nIP: 198.51.100.95\nUser agent (sent by the client): $hostileJson",
        )
    }

    @Test
    @Order(2)
    fun `keeps each wrong code, counts locked-out ones, and mails about the first in each clock hour`() {
        startAt("2026-12-15T10:55:00Z")
        val step = passwordStep(owner, "198.51.100.93")
        for (index in 0 until 5) {
            val answer = if (index == 0) wrongCode(step = step, ip = "198.51.100.97", userAgent = hostile) else wrongCode(step = step)
            assertThat(key(answer)).isEqualTo("401 INVALID_CODE")
        }
        assertThat(key(wrongCode(SignInPaths.VERIFY_BACKUP_CODE))).isEqualTo("401 INVALID_BACKUP_CODE")
        assertThat(subjects()).containsExactly("Wrong sign-in code")
        val first = events().first { it.code == "INVALID_CODE" }
        assertThat(mailer.sent.single().text).isEqualTo(
            "A wrong or locked-out code was sent at ${at(first)}. It only gets that far after a correct password." +
                " Later ones this hour send no email; the sign-in log has them. $recovery\n\nIP: 198.51.100.97\nUser agent (sent by the client): $hostileJson",
        )
        harness.clock.advance(Duration.ofMinutes(2))
        assertThat(key(wrongCode(step = passwordStep(owner, "198.51.100.93")))).isEqualTo("401 INVALID_CODE")
        assertThat(mailer.sent).hasSize(1)
        harness.clock.advance(Duration.ofMinutes(6))
        assertThat(key(wrongCode(step = step))).isEqualTo("400 TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE")
        assertThat(mailer.sent).hasSize(2)
        harness.clock.advance(Duration.ofMinutes(60))
        wrongCode(SignInPaths.VERIFY_BACKUP_CODE)
        assertThat(mailer.sent).hasSize(3)
        harness.clock.advance(Duration.ofMinutes(60))
        jdbc.sql("""update "twoFactor" set "lockedUntil" = ? where "userId" = ?""").params(Timestamp.from(harness.clock.instant().plusSeconds(60)), owner.id).update()
        // A locked-out code uses up no try, so one pending sign-in can send any number of them.
        val locked = passwordStep(owner)
        repeat(2) { assertThat(key(wrongCode(step = locked, ip = "198.51.100.92"))).isEqualTo("429 ACCOUNT_TEMPORARILY_LOCKED") }
        assertThat(mailer.sent).hasSize(4)
        assertThat(events().filter { it.code != null }.map { listOf(it.code, it.kind, it.count) }).containsExactly(
            listOf("INVALID_CODE", "own", 1), listOf("INVALID_CODE", "own", 1), listOf("INVALID_CODE", "own", 1),
            listOf("INVALID_CODE", "own", 1), listOf("INVALID_CODE", "own", 1),
            listOf("INVALID_BACKUP_CODE", "own", 1),
            listOf("INVALID_CODE", "own", 1),
            listOf("TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE", "own", 1),
            listOf("INVALID_BACKUP_CODE", "own", 1),
            listOf("ACCOUNT_TEMPORARILY_LOCKED", "counted", 2),
        )
    }

    @Test
    @Order(3)
    fun `wrong codes sent at once mail once`() {
        startAt("2026-12-16T14:30:00Z")
        val steps = (1..3).map { passwordStep(owner) }
        val answers = steps.map { step -> pool.submit(Callable { wrongCode(step = step) }) }.map { it.get(30, TimeUnit.SECONDS) }
        assertThat(answers.map(::key)).containsOnly("401 INVALID_CODE")
        assertThat(subjects()).containsExactly("Wrong sign-in code")
        assertThat(events().count { it.code == "INVALID_CODE" }).isEqualTo(3)
    }

    @Test
    @Order(4)
    fun `counts other answers in one row per client, path, status, code and clock hour`() {
        startAt("2026-12-17T12:10:00Z")
        val statuses = (1..5).map { harness.post(SignInPaths.SIGN_IN, mapOf("email" to owner.email, "password" to "not it"), ip = "198.51.100.88").status }
        assertThat(statuses).containsExactly(401, 401, 401, 429, 429)
        // A client is its address as the per-IP limit reads it: an IPv6 client is its /64.
        for (ip in listOf("198.51.100.89", "::ffff:198.51.100.89", "2001:db8:1:2::1", "2001:DB8:1:2::2", "2001:db8:1:3::1")) {
            assertThat(junk(ip, userAgent = "x".repeat(8000)).status).isEqualTo(401)
        }
        assertThat((1..4).map { junk("198.51.100.90").status }).containsExactly(401, 401, 401, 429)
        assertThat(junk("198.51.100.91", path = SignInPaths.VERIFY_BACKUP_CODE).status).isEqualTo(401)
        assertThat(junk("198.51.100.91").status).isEqualTo(401)
        // Refused by the schema, before the per-IP limit: they count in the log, not toward the limit.
        assertThat(key(junk("198.51.100.91", body = mapOf("trustDevice" to true)))).isEqualTo("400 VALIDATION_ERROR")
        assertThat(key(junk("198.51.100.91", body = mapOf("code" to 0)))).isEqualTo("400 VALIDATION_ERROR")
        assertThat(junk("198.51.100.91").status).isEqualTo(401)
        harness.clock.advance(Duration.ofHours(1))
        assertThat(junk("198.51.100.89").status).isEqualTo(401)
        val totp = SignInPaths.VERIFY_TOTP
        val stale = "INVALID_TWO_FACTOR_COOKIE"
        val rows = events()
        assertThat(rows.map { listOf(it.ip, it.path, it.status, it.code, it.count) }).containsExactly(
            listOf("198.51.100.88", SignInPaths.SIGN_IN, 401, "INVALID_EMAIL_OR_PASSWORD", 1),
            listOf("198.51.100.88", SignInPaths.SIGN_IN, 401, "INVALID_EMAIL_OR_PASSWORD", 1),
            listOf("198.51.100.88", SignInPaths.SIGN_IN, 401, "INVALID_EMAIL_OR_PASSWORD", 1),
            listOf("198.51.100.88", SignInPaths.SIGN_IN, 429, null, 2),
            listOf("198.51.100.89", totp, 401, stale, 2),
            listOf("2001:0db8:0001:0002:0000:0000:0000:0001", totp, 401, stale, 2),
            listOf("2001:0db8:0001:0003:0000:0000:0000:0001", totp, 401, stale, 1),
            listOf("198.51.100.90", totp, 401, stale, 3),
            listOf("198.51.100.90", totp, 429, null, 1),
            listOf("198.51.100.91", SignInPaths.VERIFY_BACKUP_CODE, 401, stale, 1),
            listOf("198.51.100.91", totp, 401, stale, 2),
            listOf("198.51.100.91", totp, 400, "VALIDATION_ERROR", 2),
            listOf("198.51.100.89", totp, 401, stale, 1),
        )
        assertThat(rows[4].userAgent).hasSize(256)
        assertThat(rows[4].bucket).isEqualTo("198.51.100.89|$totp|401|$stale||${Math.floorDiv(rows[4].at.toEpochMilli(), 3_600_000L)}")
        assertThat(rows[3].account).isEqualTo("owner")
        assertThat(rows[3].bucket).startsWith("198.51.100.88|${SignInPaths.SIGN_IN}|429||owner|")
    }

    @Test
    @Order(5)
    fun `past 50 new counted rows in an hour, clients share one row per answer`() {
        startAt("2026-12-18T15:10:00Z")
        for (index in 0 until 52) assertThat(junk("2001:db8:4:${index.toString(16)}::1").status).isEqualTo(401)
        assertThat(junk("2001:db8:4:0::2").status).isEqualTo(401)
        harness.clock.advance(Duration.ofMinutes(2))
        assertThat(junk("2001:db8:4:1::1").status).isEqualTo(401)
        assertThat(junk("2001:db8:4:fe::1").status).isEqualTo(401)
        harness.clock.advance(Duration.ofHours(1))
        assertThat(junk("2001:db8:4:ff::1").status).isEqualTo(401)
        val v6 = { group: Int -> "2001:0db8:0004:${group.toString(16).padStart(4, '0')}:0000:0000:0000:0001" }
        assertThat(events().map { listOf(it.ip, it.userAgent, it.count) }).containsExactlyElementsOf(
            listOf(listOf(v6(0), "node", 2), listOf(v6(1), "node", 2)) +
                (2 until 50).map { listOf(v6(it), "node", 1) } +
                listOf(listOf(null, null, 3), listOf(v6(0xff), "node", 1)),
        )
        assertThat(shape(events().slice(50..50))).containsExactly(listOf(SignInPaths.VERIFY_TOTP, 401, "INVALID_TWO_FACTOR_COOKIE"))
        assertThat(events()[50].bucket).startsWith("*|")
    }

    @Test
    @Order(6)
    fun `refused requests sent at once land in one counted row`() {
        startAt("2026-12-19T09:30:00Z")
        val answers = (1..20).map {
            pool.submit(Callable { harness.post(SignInPaths.SIGN_IN, mapOf("email" to owner.email, "password" to "not it"), ip = "198.51.100.88") })
        }.map { it.get(30, TimeUnit.SECONDS) }
        val limited = answers.count { it.status == 429 }
        assertThat(limited).isGreaterThanOrEqualTo(17)
        assertThat(events().filter { it.bucket != null }.map { it.count }).containsExactly(limited)
        assertThat(events().count { it.bucket == null }).isEqualTo(20 - limited)
    }

    @Test
    @Order(7)
    fun `the answer waits for its row, own or counted`() {
        startAt("2026-12-20T09:30:00Z")
        harness.post(SignInPaths.SIGN_IN, mapOf("email" to owner.email, "password" to "not it"))
        assertThat(events()).hasSize(1)
        junk("198.51.100.7")
        assertThat(events()).hasSize(2)
    }

    @Test
    @Order(8)
    fun `a client that hangs up before the answer still leaves its row and email`() {
        startAt("2026-12-21T09:30:00Z")
        val step = passwordStep(owner)
        val body = """{"code":"${harness.wrongCode(owner)}"}"""
        harness.clock.advance(Duration.ofMillis(1))
        Socket("127.0.0.1", harness.app.port).use { socket ->
            val request = listOf(
                "POST ${SignInPaths.BASE}${SignInPaths.VERIFY_TOTP} HTTP/1.1",
                "Host: 127.0.0.1:${harness.app.port}",
                "Content-Type: application/json",
                "Content-Length: ${body.length}",
                "Origin: ${TestEnv.ORIGIN}",
                "X-Forwarded-For: 198.51.100.77",
                "Cookie: $step",
                "",
                body,
            ).joinToString("\r\n")
            socket.getOutputStream().write(request.toByteArray())
            socket.getOutputStream().flush()
        }
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
        while (mailer.sent.isEmpty() && System.nanoTime() < deadline) Thread.sleep(20)
        assertThat(shape(events())).containsExactly(listOf(SignInPaths.SIGN_IN, 200, null), listOf(SignInPaths.VERIFY_TOTP, 401, "INVALID_CODE"))
        assertThat(subjects()).containsExactly("Wrong sign-in code")
        assertThat(mailer.sent.single().text).endsWith("\n\nIP: 198.51.100.77\nUser agent (sent by the client): none")
    }

    @Test
    @Order(9)
    fun `H20 a forwarded address that isn't one is no address in the log`() {
        startAt("2026-12-22T09:30:00Z")
        assertThat(junk("x".repeat(100)).status).isEqualTo(401)
        assertThat(junk("198.51.100.1, 198.51.100.2").status).isEqualTo(401)
        val rows = events()
        assertThat(rows.map { it.ip }).containsExactly(null, "198.51.100.2")
        assertThat(rows[0].bucket).startsWith("|${SignInPaths.VERIFY_TOTP}|")
    }

    @Test
    @Order(10)
    fun `holds the answer for a slow mail, but not past 3 seconds`() {
        startAt("2026-12-23T09:30:00Z")
        LogCapture().use { logs ->
            mailer.delay = Duration.ofMillis(100)
            assertThat(harness.signIn(owner).second.status).isEqualTo(200)
            assertThat(subjects()).containsExactly("Owner sign-in")
            mailer.delay = Duration.ofSeconds(5)
            val started = System.nanoTime()
            assertThat(harness.signIn(owner).second.status).isEqualTo(200)
            val waited = Duration.ofNanos(System.nanoTime() - started)
            assertThat(waited).isBetween(Duration.ofMillis(2_900), Duration.ofMillis(4_900))
            assertThat(logs.lines.filter { it.startsWith("Sign-in alert") }).containsExactly("Sign-in alert still sending after 3 s.")
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
            while (mailer.sent.size < 2 && System.nanoTime() < deadline) Thread.sleep(50)
        }
        mailer.delay = Duration.ZERO
        assertThat(subjects()).containsExactly("Owner sign-in", "Owner sign-in")
    }

    @Test
    @Order(11)
    fun `leaves out answers that never reach the database, prunes rows after 90 days, and survives a failed mail`() {
        startAt("2026-12-24T18:30:00Z")
        assertThat(harness.post(SignInPaths.VERIFY_TOTP, mapOf("code" to "123456")).status).isEqualTo(401)
        assertThat(harness.post(SignInPaths.SIGN_OUT, cookie = "${AuthHarness.SESSION}=x").status).isEqualTo(200)
        assertThat(harness.getSession("${AuthHarness.SESSION}=x").status).isEqualTo(200)
        assertThat(events()).isEmpty()
        val now = harness.clock.instant()
        for ((id, age) in listOf("old" to Duration.ofDays(91), "recent" to Duration.ofDays(89))) {
            jdbc.sql("""insert into "authEvent" ("id", "createdAt", "path", "status", "count") values (?, ?, '/sign-in/email', 401, 1)""")
                .params(id, Timestamp.from(now.minus(age))).update()
        }
        mailer.result = SendResult.FAILED
        LogCapture().use { logs ->
            assertThat(harness.signIn(owner).second.status).isEqualTo(200)
            assertThat(logs.lines.filter { it.startsWith("Sign-in") }).containsExactly("Sign-in alert failed.")
        }
        val ids = jdbc.sql("""select "id" from "authEvent" where "id" in ('old', 'recent')""").query(String::class.java).list()
        assertThat(ids).containsExactly("recent")
        assertThat(events().map { it.path }).containsExactly(SignInPaths.SIGN_IN, SignInPaths.SIGN_IN, SignInPaths.VERIFY_TOTP)
    }

    @Test
    @Order(12)
    fun `a failed wrong-code email lets the hour's next wrong code mail, and a failed owner email gives nothing back`() {
        startAt("2026-12-25T17:10:00Z")
        LogCapture().use { logs ->
            mailer.result = SendResult.FAILED
            wrongCode()
            mailer.result = SendResult.SENT
            wrongCode()
            mailer.result = SendResult.FAILED
            assertThat(harness.signIn(owner).second.status).isEqualTo(200)
            mailer.result = SendResult.SENT
            wrongCode()
            assertThat(logs.lines.filter { it.startsWith("Sign-in") }).containsExactly("Sign-in alert failed.", "Sign-in alert failed.")
        }
        assertThat(subjects()).containsExactly("Wrong sign-in code", "Wrong sign-in code", "Owner sign-in")
    }

    @Test
    @Order(13)
    fun `the account of each sign-in answer is the owner's email, else the role of the account a 200 is for`() {
        startAt("2026-12-26T11:30:00Z")
        for ((email, password) in listOf(
            owner.email to owner.password,
            owner.email to "not the owner's password",
            "Owner@Example.COM" to "not the owner's password",
            member.email to member.password,
            member.email to "not the member's password",
            premium.email.uppercase() to premium.password,
            premium.email to "not the password",
            "nobody@example.com" to member.password,
        )) {
            harness.post(SignInPaths.SIGN_IN, mapOf("email" to email, "password" to password))
        }
        assertThat(events().map { listOf(it.status, it.account) }).containsExactly(
            listOf(200, "owner"), listOf(401, "owner"), listOf(401, "owner"),
            listOf(200, "member"), listOf(401, null),
            listOf(200, "premium"), listOf(401, null), listOf(401, null),
        )
    }

    @Test
    @Order(14)
    fun `the account of each code check is its pending sign-in's user, and unknown otherwise`() {
        startAt("2026-12-27T12:40:00Z")
        val ownerSession = harness.signIn(owner).cookie
        val memberSession = harness.signIn(member).cookie
        wrongCode(step = passwordStep(member), person = member)
        harness.post(SignInPaths.VERIFY_BACKUP_CODE, mapOf("code" to "abcde-fghij"), cookie = passwordStep(member))
        // A session is ignored: with the member's session and the owner's pending sign-in, the code is the owner's.
        val both = "$memberSession; ${passwordStep(owner)}"
        assertThat(harness.post(SignInPaths.VERIFY_TOTP, mapOf("code" to harness.freshCode(owner)), cookie = both).status).isEqualTo(200)
        assertThat(key(harness.post(SignInPaths.VERIFY_TOTP, mapOf("code" to harness.freshCode(owner)), cookie = ownerSession))).isEqualTo("401 INVALID_TWO_FACTOR_COOKIE")
        junk(harness.nextIp())
        assertThat(events().filter { it.path != SignInPaths.SIGN_IN }.map { listOf(it.path, it.status, it.code, it.account) }).containsExactly(
            listOf(SignInPaths.VERIFY_TOTP, 200, null, "owner"),
            listOf(SignInPaths.VERIFY_TOTP, 200, null, "member"),
            listOf(SignInPaths.VERIFY_TOTP, 401, "INVALID_CODE", "member"),
            listOf(SignInPaths.VERIFY_BACKUP_CODE, 401, "INVALID_BACKUP_CODE", "member"),
            listOf(SignInPaths.VERIFY_TOTP, 200, null, "owner"),
            listOf(SignInPaths.VERIFY_TOTP, 401, "INVALID_TWO_FACTOR_COOKIE", null),
        )
    }

    @Test
    @Order(15)
    fun `an expired pending sign-in counts as none`() {
        startAt("2026-12-28T13:10:00Z")
        val step = passwordStep(member)
        harness.clock.advance(Duration.ofSeconds(601))
        assertThat(key(harness.post(SignInPaths.VERIFY_TOTP, mapOf("code" to harness.freshCode(member)), cookie = step))).isEqualTo("401 INVALID_TWO_FACTOR_COOKIE")
        assertThat(events().filter { it.path == SignInPaths.VERIFY_TOTP }.map { listOf(it.status, it.code, it.account) })
            .containsExactly(listOf(401, "INVALID_TWO_FACTOR_COOKIE", null))
        assertThat(mailer.sent).isEmpty()
    }

    @Test
    @Order(16)
    fun `premium accounts' and members' codes send no email and leave the owner's wrong-code email for the owner`() {
        startAt("2026-12-29T13:50:00Z")
        val wrongCodeSlots = { jdbc.sql("""select count(*) from "rateLimit" where "key" like 'sign-in-log|wrong-code|%'""").query(Int::class.java).single() }
        for ((index, account) in listOf(member, premium).withIndex()) {
            assertThat(harness.signIn(account).second.status).isEqualTo(200)
            assertThat(harness.signIn(account, SignInPaths.VERIFY_BACKUP_CODE, account.backupCodes[1 + index]).second.status).isEqualTo(200)
            assertThat(wrongCode(step = passwordStep(account), person = account).status).isEqualTo(401)
            assertThat(wrongCode(SignInPaths.VERIFY_BACKUP_CODE, step = passwordStep(account), person = account).status).isEqualTo(401)
            jdbc.sql("""update "twoFactor" set "lockedUntil" = ? where "userId" = ?""").params(Timestamp.from(harness.clock.instant().plusSeconds(60)), account.id).update()
            assertThat(key(harness.signIn(account).second)).isEqualTo("429 ACCOUNT_TEMPORARILY_LOCKED")
            jdbc.sql("""update "twoFactor" set "lockedUntil" = null, "failedVerificationCount" = 0 where "userId" = ?""").param(account.id).update()
        }
        assertThat(events().filter { it.path != SignInPaths.SIGN_IN }.map { it.account }.distinct()).containsExactly("member", "premium")
        assertThat(mailer.sent).isEmpty()
        assertThat(wrongCodeSlots()).isZero()
        assertThat(key(harness.signIn(owner, code = harness.wrongCode(owner)).second)).isEqualTo("401 INVALID_CODE")
        assertThat(key(harness.signIn(owner, code = harness.wrongCode(owner)).second)).isEqualTo("401 INVALID_CODE")
        assertThat(harness.signIn(owner).second.status).isEqualTo(200)
        assertThat(subjects()).containsExactly("Wrong sign-in code", "Owner sign-in")
        assertThat(wrongCodeSlots()).isEqualTo(1)
    }

    @Test
    @Order(17)
    fun `counted rows are kept apart by account`() {
        startAt("2026-12-30T14:20:00Z")
        jdbc.sql("""update "twoFactor" set "lockedUntil" = ?""").param(Timestamp.from(harness.clock.instant().plusSeconds(600))).update()
        for (person in listOf(member, owner)) {
            val (_, second, _) = harness.signIn(person, ip = "198.51.100.230")
            assertThat(key(second)).isEqualTo("429 ACCOUNT_TEMPORARILY_LOCKED")
        }
        assertThat(events().filter { it.path == SignInPaths.VERIFY_TOTP }.map { listOf(it.status, it.code, it.account, it.kind, it.count) }).containsExactly(
            listOf(429, "ACCOUNT_TEMPORARILY_LOCKED", "member", "counted", 1),
            listOf(429, "ACCOUNT_TEMPORARILY_LOCKED", "owner", "counted", 1),
        )
    }

    @Test
    @Order(18)
    fun `refusals before the sign-in budget are counted, with the owner's account when the body names the owner`() {
        startAt("2026-12-31T10:00:00Z")
        harness.post(SignInPaths.SIGN_IN, mapOf("email" to " OWNER@example.com", "password" to "x"), origin = "https://evil.example")
        harness.post(SignInPaths.SIGN_IN, mapOf("email" to owner.email, "password" to "x", "rememberMe" to false))
        harness.post(SignInPaths.SIGN_IN, mapOf("email" to member.email, "password" to 5))
        harness.post(SignInPaths.VERIFY_TOTP, mapOf("code" to "123456"), cookie = passwordStep(member), origin = null)
        harness.post(SignInPaths.VERIFY_BACKUP_CODE, mapOf("code" to "x"), cookie = passwordStep(member))
        // Refused by the handler, still before the budget: the account comes from the body, as today.
        harness.post(SignInPaths.SIGN_IN, mapOf("email" to " owner@example.com", "password" to "x"))
        harness.post(SignInPaths.SIGN_IN, mapOf("email" to owner.email, "password" to "x".repeat(129)))
        assertThat(events().map { listOf(it.path, it.status, it.code, it.account, it.kind) }).containsExactly(
            listOf(SignInPaths.SIGN_IN, 403, "INVALID_ORIGIN", "owner", "counted"),
            listOf(SignInPaths.SIGN_IN, 400, "VALIDATION_ERROR", "owner", "counted"),
            listOf(SignInPaths.SIGN_IN, 400, "VALIDATION_ERROR", null, "counted"),
            listOf(SignInPaths.SIGN_IN, 200, null, "member", "own"),
            listOf(SignInPaths.VERIFY_TOTP, 403, "MISSING_OR_NULL_ORIGIN", null, "counted"),
            listOf(SignInPaths.SIGN_IN, 200, null, "member", "own"),
            listOf(SignInPaths.VERIFY_BACKUP_CODE, 400, "VALIDATION_ERROR", null, "counted"),
            listOf(SignInPaths.SIGN_IN, 400, "INVALID_EMAIL", "owner", "counted"),
            listOf(SignInPaths.SIGN_IN, 400, "PASSWORD_TOO_LONG", "owner", "counted"),
        )
    }

    @Test
    @Order(21)
    fun `a flood of sign-ins refused before the budget adds one counted row per answer and hour, not a row each`() {
        startAt("2027-01-03T10:00:00Z")
        val ip = "198.51.100.150"
        val sent = listOf(
            Triple(mapOf("email" to "a@b.example", "password" to "x"), null, "403 MISSING_OR_NULL_ORIGIN"),
            Triple(mapOf("email" to "a@b.example", "password" to "x"), "https://evil.example", "403 INVALID_ORIGIN"),
            Triple(mapOf("email" to "a@b.example", "password" to 1), TestEnv.ORIGIN, "400 VALIDATION_ERROR"),
            Triple(mapOf("email" to "not an email", "password" to "x"), TestEnv.ORIGIN, "400 INVALID_EMAIL"),
            Triple(mapOf("email" to "a@b.example", "password" to "x".repeat(200)), TestEnv.ORIGIN, "400 PASSWORD_TOO_LONG"),
        )
        val budget = { jdbc.sql("""select count(*) from "rateLimit" where "key" like 'global|/sign-in/email|%'""").query(Int::class.java).single() }
        val budgetRows = budget()
        repeat(20) {
            for ((body, origin, answer) in sent) assertThat(key(harness.post(SignInPaths.SIGN_IN, body, ip = ip, origin = origin))).isEqualTo(answer)
        }
        val rows = events()
        assertThat(rows).hasSize(sent.size)
        assertThat(rows.map { listOf(it.status, it.code, it.kind, it.count) }).containsExactlyElementsOf(
            sent.map { (_, _, answer) -> listOf(answer.substringBefore(' ').toInt(), answer.substringAfter(' '), "counted", 20) },
        )
        assertThat(budget()).isEqualTo(budgetRows)
    }

    @Test
    @Order(19)
    fun `an owner's account an older script left a member gets no account in the log, and still mails`() {
        startAt("2027-01-01T10:00:00Z")
        jdbc.sql("""update "user" set "role" = 'member' where "id" = ?""").param(owner.id).update()
        try {
            assertThat(key(harness.signIn(owner, code = harness.wrongCode(owner)).second)).isEqualTo("401 INVALID_CODE")
            assertThat(harness.signIn(owner).second.status).isEqualTo(200)
        } finally {
            jdbc.sql("""update "user" set "role" = 'owner' where "id" = ?""").param(owner.id).update()
        }
        assertThat(events().map { listOf(it.path, it.status, it.code, it.account) }).containsExactly(
            listOf(SignInPaths.SIGN_IN, 200, null, "owner"),
            listOf(SignInPaths.VERIFY_TOTP, 401, "INVALID_CODE", null),
            listOf(SignInPaths.SIGN_IN, 200, null, "owner"),
            listOf(SignInPaths.VERIFY_TOTP, 200, null, null),
        )
        assertThat(subjects()).containsExactly("Wrong sign-in code", "Owner sign-in")
    }

    @Test
    @Order(20)
    fun `a code check whose secret can't be read is counted with its account`() {
        startAt("2027-01-02T10:00:00Z")
        val other = com.gahyki.theweb.crypto.SecretBox("not-the-secret-this-server-runs-with-0123456789")
        val person = harness.fixtures.person("unreadable-log@example.com", "premium")
        jdbc.sql("""update "twoFactor" set "secret" = ? where "userId" = ?""").params(other.encrypt(person.totpSecret), person.id).update()
        assertThat(harness.signIn(person).second.status).isEqualTo(500)
        assertThat(events().filter { it.path == SignInPaths.VERIFY_TOTP }.map { listOf(it.status, it.code, it.account, it.kind) })
            .containsExactly(listOf(500, null, "premium", "counted"))
    }
}
