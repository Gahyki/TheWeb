package com.gahyki.theweb.registration

import com.gahyki.theweb.contract.RegistrationContract
import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.crypto.Base32Text
import com.gahyki.theweb.crypto.PasswordHash
import com.gahyki.theweb.crypto.SecretBox
import com.gahyki.theweb.crypto.Totp
import com.gahyki.theweb.json.JsonWriter
import com.gahyki.theweb.registration.RegistrationHarness.Companion.backupCodesOf
import com.gahyki.theweb.support.TotpHelper.codeAt
import com.gahyki.theweb.registration.RegistrationHarness.Companion.codeOf
import com.gahyki.theweb.registration.RegistrationHarness.Companion.field
import com.gahyki.theweb.support.TotpHelper.secretOf
import com.gahyki.theweb.support.Answer
import com.gahyki.theweb.support.LogCapture
import com.gahyki.theweb.support.TestDatabase
import com.gahyki.theweb.support.TestEnv
import com.gahyki.theweb.support.WithOpenBudgets
import com.gahyki.theweb.validation.PersonName
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestInstance
import java.sql.Timestamp
import java.time.Duration
import java.time.Instant

@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class RegistrationTest {
    private val database = TestDatabase.fresh()
    private val harness = RegistrationHarness(database, WithOpenBudgets::class.java, WithRecordingPasswordHash::class.java)
    private val hashes: RecordingPasswordHash = harness.app.bean()
    private val box = SecretBox(TestEnv.SECRET)
    private val contract = RegistrationContract.current
    private val start: Instant = harness.clock.instant()

    @AfterAll
    fun stop() {
        harness.close()
        database.close()
    }

    @BeforeEach
    fun resetClock() {
        harness.clock.set(start)
    }

    private fun stepBody(path: String, token: Any?): Map<String, Any?> = when (path) {
        "/register/finish" -> mapOf("token" to token, "password" to MEMBER_PASSWORD, "code" to "123456") + NAMES
        "/register/start" -> mapOf("token" to token) + NAMES
        else -> mapOf("token" to token)
    }

    private fun assertRefused(answer: Answer, code: String, status: Int? = null) {
        val expected = contract.errors[code]
        assertThat(answer.status).`as`("$code: $answer").isEqualTo(status ?: expected!!.status)
        assertThat(field(answer, "code")).`as`(answer.text).isEqualTo(code)
        if (expected != null) assertThat(answer.text).isEqualTo(JsonWriter.write(mapOf("message" to expected.message, "code" to code)))
        assertThat(answer.header("content-type")).isEqualTo("application/json")
    }

    private fun twoFactorOf(email: String): Map<String, Any?> = database.jdbc.sql(
        """select t."secret", t."backupCodes", t."verified", t."failedVerificationCount", t."lockedUntil", t."lastAcceptedStep"
           from "twoFactor" t join "user" u on u."id" = t."userId" where u."email" = ?""",
    ).param(email).query { r, _ ->
        mapOf(
            "secret" to r.getString(1), "backupCodes" to r.getString(2), "verified" to r.getBoolean(3),
            "failed" to r.getInt(4), "lockedUntil" to r.getObject(5), "step" to r.getObject(6),
        )
    }.single()

    @Test
    fun `every other path near the steps is 404 before any limit row or database call`() {
        val member = harness.register("listed@example.com")
        val ownerCookie = harness.fixtures.sessionCookie(harness.fixtures.session(harness.owner.id))
        harness.app.database.reset()
        val limits = harness.rateLimitRows()
        for (cookie in listOf(null, ownerCookie)) {
            for (path in listOf("/register", "/register/", "/register/check/", "/register/other", "/REGISTER/check", "/two-factor/enable", "/sign-up/email")) {
                val answer = harness.post(path, mapOf("token" to member.token, "password" to MEMBER_PASSWORD, "code" to "123456"), cookie = cookie)
                assertThat(answer.status).`as`("$path $cookie").isEqualTo(404)
                assertThat(answer.text).isEqualTo("""{"error":"Not found."}""")
            }
            for (path in STEPS) {
                val headers = mapOf("Origin" to TestEnv.ORIGIN) + (if (cookie == null) emptyMap() else mapOf("Cookie" to cookie))
                assertThat(harness.app.client().get("/api/auth$path", headers).status).`as`("GET $path").isEqualTo(404)
            }
        }
        assertThat(harness.rateLimitRows()).isEqualTo(limits)
        assertThat(harness.app.database.connections).isZero()
    }

    @Test
    fun `the password is hashed only after a correct code`() {
        val token = harness.invite("hashed@example.com").token
        val before = hashes.made.size
        val uri = harness.startSetup(token)
        assertRefused(harness.finish(token, MEMBER_PASSWORD, harness.wrongCode(uri)), "INVALID_SETUP_CODE")
        assertThat(hashes.made.size).`as`("a start or a wrong code hashed the password").isEqualTo(before)
        assertThat(harness.finish(token, MEMBER_PASSWORD, harness.code(uri)).status).isEqualTo(200)
        assertThat(hashes.made.size).isEqualTo(before + 1)
    }

    @Test
    fun `H8 a missing or malformed token, password or code is 400 on every step, naming the field but not the value, and spends nothing`() {
        val token = harness.invite("malformed@example.com").token
        val before = harness.stored()
        val limits = harness.rateLimitRows()
        for (path in STEPS) {
            for (bad in listOf<Any?>(MISSING, null, "", token.drop(1), "${token}x", "${token.drop(2)}-_", 12345, listOf(token), "${token.dropLast(1)}١")) {
                val body = stepBody(path, bad).let { if (bad === MISSING) it - "token" else it }
                val answer = harness.post(path, body)
                assertThat(answer.status).`as`("$path $bad").isEqualTo(400)
                assertThat(field(answer, "code")).isEqualTo("VALIDATION_ERROR")
                assertThat(field(answer, "message")).contains("token").doesNotContain(token.drop(2))
            }
        }
        for ((password, code) in listOf<Pair<Any?, Any?>>(
            MISSING to "123456", 12345678901234L to "123456", MEMBER_PASSWORD to "12345", MEMBER_PASSWORD to "1234567",
            MEMBER_PASSWORD to "12345a", MEMBER_PASSWORD to 123456, MEMBER_PASSWORD to MISSING, MEMBER_PASSWORD to "١٢٣٤٥٦",
            MEMBER_PASSWORD to " 123456", MEMBER_PASSWORD to "123456\n",
        )) {
            val body = linkedMapOf<String, Any?>("token" to token, "password" to password, "code" to code).filterValues { it !== MISSING } + NAMES
            val answer = harness.post("/register/finish", body)
            assertThat(answer.status).`as`("$password $code").isEqualTo(400)
            assertThat(field(answer, "code")).isEqualTo("VALIDATION_ERROR")
        }
        val array = harness.post("/register/check", "[]")
        assertThat(array.text).isEqualTo("""{"message":"[body] Invalid input: expected object, received array","code":"VALIDATION_ERROR"}""")
        assertThat(harness.stored()).isEqualTo(before)
        assertThat(harness.rateLimitRows()).isEqualTo(limits)
    }

    @Test
    fun `start and finish need a first and a last name by the contact form's rule, refused before any setup, limit or budget, naming the field but not the value`() {
        val token = harness.invite("names@example.com").token
        val before = harness.stored()
        val limits = harness.rateLimitRows()
        val refused = listOf<Pair<Any?, String>>(
            MISSING to "Invalid input: expected string, received undefined",
            null to "Invalid input: expected string, received null",
            42 to "Invalid input: expected string, received number",
            "" to PersonName.EMPTY_REASON,
            " \u00a0\t " to PersonName.EMPTY_REASON,
            "\uae40\uc9c0\uc218" to PersonName.FORMAT_REASON,
            "\u0395\u03bb\u03ad\u03bd\u03b7" to PersonName.FORMAT_REASON,
            "Kelvin\u212a" to PersonName.FORMAT_REASON,
            "Zero\u200bwidth" to PersonName.FORMAT_REASON,
            "Line\nbreak" to PersonName.FORMAT_REASON,
            "x".repeat(101) to "Too big: expected string to have <=100 characters",
            "x".repeat(PersonName.CAP + 1) to "Too big: expected string to have <=1024 characters",
        )
        for (path in listOf("/register/start", "/register/finish")) {
            for (field in listOf("firstName", "lastName")) {
                for ((value, reason) in refused) {
                    val body = stepBody(path, token).let { if (value === MISSING) it - field else it + (field to value) }
                    val answer = harness.post(path, body)
                    assertThat(answer.text).`as`("$path $field $value").isEqualTo(JsonWriter.write(mapOf("message" to "[body.$field] $reason", "code" to "VALIDATION_ERROR")))
                }
            }
        }
        assertThat(harness.stored()).isEqualTo(before)
        assertThat(harness.rateLimitRows()).isEqualTo(limits)
        assertThat(harness.store.read(token, harness.clock.instant())?.record?.setup).isNull()
    }

    @Test
    fun `finish stores the names it was sent, trimmed, in NFC and with typographic punctuation mapped, and name stays the role's label`() {
        val email = "stored-names@example.com"
        // Start checks its own names; finish's are the ones kept.
        val token = harness.invite(email).token
        val uri = harness.startSetup(token)
        val names = mapOf("firstName" to "  Zoe\u0308\u00a0Ann ", "lastName" to "O\u2019Bri\u0301en\u2013Smith")
        assertThat(harness.finish(token, MEMBER_PASSWORD, harness.code(uri), names = names).status).isEqualTo(200)
        val row = database.jdbc.sql("""select "name", "firstName", "lastName" from "user" where "email" = ?""").param(email)
            .query { r, _ -> listOf(r.getString(1), r.getString(2), r.getString(3)) }.single()
        assertThat(row).containsExactly("Member", "Zo\u00eb Ann", "O'Br\u00eden-Smith")
        // The longest name the rule takes, in both fields.
        val longest = "\u00e9".repeat(100)
        harness.register("longest-names@example.com", names = mapOf("firstName" to longest, "lastName" to "e\u0301".repeat(100)))
        assertThat(database.jdbc.sql("""select "firstName" || '|' || "lastName" from "user" where "email" = 'longest-names@example.com'""").query(String::class.java).single())
            .isEqualTo("$longest|$longest")
    }

    @Test
    fun `an unknown, expired, cancelled, replaced, used or owner's invite is 401 on every step, and changes nothing`() {
        val cancelled = harness.invite("cancelled@example.com")
        harness.store.cancel("cancelled@example.com", harness.clock.instant())
        val replaced = harness.invite("replaced@example.com")
        harness.invite("replaced@example.com")
        val used = harness.register("used@example.com")
        // create refuses the owner's email, so these rows are written by hand.
        val owner = harness.plant(TestEnv.OWNER_EMAIL)
        val ownerUpperCase = harness.plant(TestEnv.OWNER_EMAIL.uppercase())
        // One expired invite per step, each started and then past its end, so each step is the first to read it.
        val expired = STEPS.associateWith { path ->
            val token = harness.invite("expired${STEPS.indexOf(path)}@example.com").token
            token to harness.startSetup(token)
        }
        database.jdbc.sql("""update "verification" set "expiresAt" = ? where "value" like '%"email":"expired%'""")
            .param(Timestamp.from(harness.clock.instant().minusMillis(1))).update()
        val live = {
            harness.stored().lines().map { line ->
                line.split(";").filterNot { "expired" in it && "@example.com" in it }.joinToString(";")
            }.joinToString("\n")
        }
        val before = live()
        for (path in STEPS) {
            val tokens = mapOf(
                "unknown" to harness.fixtures.random.id(),
                "expired" to expired.getValue(path).first,
                "cancelled" to cancelled.token,
                "replaced" to replaced.token,
                "used" to used.token,
                "owner" to owner,
                "ownerUpperCase" to ownerUpperCase,
            )
            for ((label, token) in tokens) {
                val code = harness.code(if (label == "expired") expired.getValue(path).second else used.totpURI)
                val body = if (path == "/register/finish") stepBody(path, token) + ("code" to code) else stepBody(path, token)
                val answer = harness.post(path, body)
                assertThat(codeOf(answer)).`as`("$path $label").isEqualTo("INVALID_INVITE")
                assertRefused(answer, "INVALID_INVITE")
            }
        }
        assertThat(live()).isEqualTo(before)
        assertThat(database.jdbc.sql("""select count(*) from "user" where "email" like 'expired%'""").query(Int::class.java).single()).isZero()
    }

    @Test
    fun `H11 an invite whose email has an account answers exactly as an unknown invite on every step, and changes nothing`() {
        val token = harness.invite("taken@example.com").token
        val uri = harness.startSetup(token)
        harness.fixtures.person("taken@example.com")
        val before = harness.stored()
        for (path in STEPS) {
            val body = stepBody(path, token) + if (path == "/register/finish") mapOf("code" to harness.code(uri)) else emptyMap()
            val taken = harness.post(path, body)
            val unknown = harness.post(path, stepBody(path, harness.fixtures.random.id()))
            assertRefused(taken, "INVALID_INVITE")
            assertThat(taken.status to taken.text).isEqualTo(unknown.status to unknown.text)
            assertThat(taken.header("content-type") to taken.header("cache-control")).isEqualTo(unknown.header("content-type") to unknown.header("cache-control"))
        }
        assertThat(harness.stored()).isEqualTo(before)
    }

    @Test
    fun `a member registers with no session or cookie, in rows Better Auth reads, with the code's step taken (H12)`() {
        val token = harness.invite(" Member@Example.com ").token
        val checked = harness.check(token)
        assertThat(checked.status).isEqualTo(200)
        assertThat(checked.text).isEqualTo("""{"email":"$MEMBER_EMAIL"}""")

        val started = harness.start(token)
        assertThat(started.status).isEqualTo(200)
        val uri = field(started, "totpURI")!!
        assertThat(uri).startsWith("otpauth://totp/Gahyki:member%40example.com?secret=").endsWith("&issuer=Gahyki&digits=6&period=30")
        val key = secretOf(uri)
        assertThat(key).matches("[A-Z2-7]{52}")
        assertThat(harness.users(MEMBER_EMAIL)).isZero()
        val plainSecret = String(Base32Text.decode(key), Charsets.UTF_8)
        assertThat(plainSecret).matches("[a-zA-Z0-9_-]{32}")
        assertThat(harness.stored()).doesNotContain(key).doesNotContain(plainSecret)

        val finished = harness.finish(token, MEMBER_PASSWORD, harness.code(uri))
        assertThat(finished.status).isEqualTo(200)
        assertThat(finished.text).startsWith("""{"email":"$MEMBER_EMAIL","role":"member","backupCodes":[""")
        val codes = backupCodesOf(finished)
        assertThat(codes).hasSize(10).allMatch { it.matches(Regex("[a-zA-Z0-9]{5}-[a-zA-Z0-9]{5}")) }
        for (answer in listOf(checked, started, finished)) {
            assertThat(answer.setCookies).isEmpty()
            assertThat(answer.header("cache-control")).isEqualTo("no-store")
            assertThat(answer.header("content-type")).isEqualTo("application/json")
        }

        val user = database.jdbc.sql("""select "id", "name", "role", "emailVerified", "twoFactorEnabled" from "user" where "email" = ?""").param(MEMBER_EMAIL)
            .query { r, _ -> listOf<Any>(r.getString(1), r.getString(2), r.getString(3), r.getBoolean(4), r.getBoolean(5)) }.single()
        assertThat(user.drop(1)).containsExactly("Member", "member", false, true)
        val userId = user[0] as String
        val account = database.jdbc.sql("""select "accountId", "providerId", "password" from "account" where "userId" = ?""").param(userId)
            .query { r, _ -> listOf(r.getString(1), r.getString(2), r.getString(3)) }.single()
        assertThat(account.take(2)).containsExactly(userId, "credential")
        assertThat(account[2]).matches("[0-9a-f]{32}:[0-9a-f]{128}")
        assertThat(PasswordHash().verify(MEMBER_PASSWORD, account[2] as String)).isTrue()
        val twoFactor = twoFactorOf(MEMBER_EMAIL)
        assertThat(listOf(twoFactor["verified"], twoFactor["failed"], twoFactor["lockedUntil"])).containsExactly(true, 0, null)
        assertThat(twoFactor["step"]).isEqualTo(Totp.step(harness.clock.millis()))
        val secret = box.decrypt(twoFactor["secret"] as String)
        assertThat(secret).isEqualTo(plainSecret)
        assertThat(Totp.verify(Totp.key(secret), harness.code(uri, 1), harness.clock.millis())).isEqualTo(Totp.step(harness.clock.millis()) + 1)
        assertThat(box.decrypt(twoFactor["backupCodes"] as String)).isEqualTo(JsonWriter.write(codes))
        assertThat(harness.stored()).doesNotContain(key).doesNotContain(plainSecret)
        for (code in codes) assertThat(harness.stored()).doesNotContain(code)
        assertThat(database.jdbc.sql("""select count(*) from "session" where "userId" = ?""").param(userId).query(Int::class.java).single()).isZero()
        assertRefused(harness.check(token), "INVALID_INVITE")
    }

    @Test
    fun `a premium invite registers a premium account`() {
        val email = "premium@example.com"
        val created = harness.invite(email, Role.PREMIUM)
        assertThat(created.role).isEqualTo(Role.PREMIUM)
        assertThat(harness.check(created.token).text).isEqualTo("""{"email":"$email"}""")
        val uri = harness.startSetup(created.token)
        val finished = harness.finish(created.token, MEMBER_PASSWORD, harness.code(uri))
        assertThat(finished.status).isEqualTo(200)
        assertThat(finished.text).startsWith("""{"email":"$email","role":"premium","backupCodes":[""")
        val user = database.jdbc.sql("""select "name", "role", "emailVerified", "twoFactorEnabled" from "user" where "email" = ?""").param(email)
            .query { r, _ -> listOf(r.getString(1), r.getString(2), r.getBoolean(3), r.getBoolean(4)) }.single()
        assertThat(user).containsExactly("Premium", "premium", false, true)
    }

    @Test
    fun `an invite that says it is the owner's, or has an unknown role, is no invite, one with no role is a member's`() {
        for (role in listOf("owner", "admin", "Member")) {
            val token = harness.plant("as-$role@example.com", role)
            for (path in STEPS) assertRefused(harness.post(path, stepBody(path, token)), "INVALID_INVITE")
        }
        val older = harness.plant("older@example.com", role = null)
        val uri = harness.startSetup(older)
        val finished = harness.finish(older, MEMBER_PASSWORD, harness.code(uri))
        assertThat(field(finished, "role")).isEqualTo("member")
        assertThat(database.jdbc.sql("""select "role" from "user" where "email" = 'older@example.com'""").query(String::class.java).single()).isEqualTo("member")
        assertThat(database.jdbc.sql("""select count(*) from "user" where "email" like 'as-%'""").query(Int::class.java).single()).isZero()
    }

    @Test
    fun `H6 an invite the TypeScript backend made for an email only zod accepts still registers`() {
        for (email in listOf("old@ab-.example.com", "old@${"a".repeat(64)}.example.com")) {
            val token = harness.plant(email)
            assertThat(harness.check(token).text).isEqualTo("""{"email":"$email"}""")
            val uri = harness.startSetup(token)
            assertThat(harness.finish(token, MEMBER_PASSWORD, harness.code(uri)).status).`as`(email).isEqualTo(200)
            assertThat(harness.users(email)).isEqualTo(1)
        }
    }

    @Test
    fun `an invite stored with capitals answers its email as stored and makes the account in lowercase, as Better Auth's createUser does`() {
        val token = harness.plant("Mixed.Case@Example.com")
        assertThat(harness.check(token).text).isEqualTo("""{"email":"Mixed.Case@Example.com"}""")
        val uri = harness.startSetup(token)
        assertThat(uri).contains("Gahyki:Mixed.Case%40Example.com?")
        val finished = harness.finish(token, MEMBER_PASSWORD, harness.code(uri))
        assertThat(field(finished, "email")).isEqualTo("Mixed.Case@Example.com")
        assertThat(harness.users("mixed.case@example.com")).isEqualTo(1)
        assertRefused(harness.check(harness.plant("Mixed.Case@Example.com")), "INVALID_INVITE")
    }

    @Test
    fun `H1 extra body fields are refused and set nothing, the account is the invited email, a member`() {
        val email = "extra-fields@example.com"
        val token = harness.invite(email).token
        val extra = mapOf("role" to "owner", "email" to "other@example.com", "twoFactorEnabled" to false, "emailVerified" to true, "name" to "x", "id" to "fixed-id")
        val before = harness.stored()
        val started = harness.post("/register/start", extra + ("token" to token) + NAMES)
        assertThat(started.text).isEqualTo("""{"message":"[body] Unrecognized key","code":"VALIDATION_ERROR"}""")
        assertThat(started.status).isEqualTo(400)
        assertThat(harness.stored()).isEqualTo(before)
        val uri = harness.startSetup(token)
        val afterStart = harness.stored()
        val finished = harness.post("/register/finish", extra + mapOf("token" to token, "password" to MEMBER_PASSWORD, "code" to harness.code(uri)) + NAMES)
        assertThat(finished.status).isEqualTo(400)
        assertThat(field(finished, "code")).isEqualTo("VALIDATION_ERROR")
        assertThat(harness.stored()).isEqualTo(afterStart)
        assertThat(harness.finish(token, MEMBER_PASSWORD, harness.code(uri)).status).isEqualTo(200)
        val users = database.jdbc.sql("""select "name", "role", "emailVerified", "twoFactorEnabled", "id" = 'fixed-id' from "user" where "email" = ?""").param(email)
            .query { r, _ -> listOf(r.getString(1), r.getString(2), r.getBoolean(3), r.getBoolean(4), r.getBoolean(5)) }.list()
        assertThat(users).containsExactly(listOf("Member", "member", false, true, false))
        assertThat(database.jdbc.sql("""select count(*) from "user" where "email" = 'other@example.com' or "id" = 'fixed-id'""").query(Int::class.java).single()).isZero()
        assertThat(database.jdbc.sql("""select count(*) from "user" where "role" = 'owner'""").query(Int::class.java).single()).isEqualTo(1)
    }

    @Test
    fun `an abandoned setup leaves nothing that signs in, the link still works, and a new start makes the old key's codes wrong`() {
        val email = "abandoned@example.com"
        val token = harness.invite(email).token
        var oldUri = harness.startSetup(token)
        assertThat(harness.users(email)).isZero()
        assertThat(harness.check(token).status).isEqualTo(200)
        var newUri = harness.startSetup(token)
        // Two keys share a current code about once in a million setups; start again if they do.
        while ((-1L..1L).any { harness.code(newUri, it) == harness.code(oldUri) }) {
            oldUri = newUri
            newUri = harness.startSetup(token)
        }
        assertThat(secretOf(newUri)).isNotEqualTo(secretOf(oldUri))
        assertRefused(harness.finish(token, MEMBER_PASSWORD, harness.code(oldUri)), "INVALID_SETUP_CODE")
        assertThat(harness.users(email)).isZero()
        assertThat(harness.finish(token, MEMBER_PASSWORD, harness.code(newUri)).status).isEqualTo(200)
    }

    @Test
    fun `an invite allows 4 wrong codes, keeps the count across a restart, and the 5th ends it`() {
        val email = "wrong@example.com"
        val created = harness.invite(email)
        val wrongCodes = { harness.store.list(harness.clock.instant()).firstOrNull { it.email == email }?.wrongCodes }
        var uri = harness.startSetup(created.token)
        for (tries in 1..4) {
            assertRefused(harness.finish(created.token, MEMBER_PASSWORD, harness.wrongCode(uri)), "INVALID_SETUP_CODE")
            assertThat(wrongCodes()).isEqualTo(tries)
        }
        uri = harness.startSetup(created.token)
        assertThat(wrongCodes()).isEqualTo(4)
        assertThat(harness.store.read(created.token, harness.clock.instant())?.expiresAt).isEqualTo(created.expiresAt)
        assertRefused(harness.finish(created.token, MEMBER_PASSWORD, harness.wrongCode(uri)), "TOO_MANY_SETUP_CODES")
        assertThat(wrongCodes()).isNull()
        assertRefused(harness.check(created.token), "INVALID_INVITE")
        assertRefused(harness.finish(created.token, MEMBER_PASSWORD, harness.code(uri)), "INVALID_INVITE")
        assertThat(harness.users(email)).isZero()
    }

    @Test
    fun `a code from the step before or after works and is the step stored (H12), one three steps away is wrong`() {
        // The middle of a step, so the request can't cross into the next.
        harness.clock.set(Instant.ofEpochMilli((Totp.step(start.toEpochMilli()) + 10) * Totp.PERIOD_MS + 15_000))
        val step = Totp.step(harness.clock.millis())
        for ((email, offset) in listOf("stale@example.com" to -1L, "early@example.com" to 1L)) {
            val token = harness.invite(email).token
            val uri = harness.startSetup(token)
            for (far in listOf(-3L, 3L, -2L, 2L)) assertRefused(harness.finish(token, MEMBER_PASSWORD, harness.code(uri, far)), "INVALID_SETUP_CODE")
            assertThat(harness.finish(token, MEMBER_PASSWORD, harness.code(uri, offset)).status).isEqualTo(200)
            assertThat(twoFactorOf(email)["step"]).`as`(email).isEqualTo(step + offset)
        }
    }

    @Test
    fun `finish before start, or with a password under 12 or over 128 UTF-16 units, is 400 and counts no code`() {
        val email = "lengths@example.com"
        val token = harness.invite(email).token
        val before = harness.stored()
        assertRefused(harness.finish(token, MEMBER_PASSWORD, "123456"), "SETUP_NOT_STARTED")
        // The setup is checked first, so a short password changes nothing about what to do next.
        assertRefused(harness.finish(token, "short", "123456"), "SETUP_NOT_STARTED")
        assertThat(harness.stored()).isEqualTo(before)
        val uri = harness.startSetup(token)
        val afterStart = harness.stored()
        for ((password, code) in listOf("x".repeat(11) to "PASSWORD_TOO_SHORT", "🪐".repeat(5) + "x" to "PASSWORD_TOO_SHORT", "x".repeat(129) to "PASSWORD_TOO_LONG")) {
            assertRefused(harness.finish(token, password, harness.wrongCode(uri)), code, 400)
            assertRefused(harness.finish(token, password, harness.code(uri)), code, 400)
        }
        assertThat(harness.stored()).isEqualTo(afterStart)
        assertThat(harness.finish(token, "🪐".repeat(6), harness.code(uri)).status).isEqualTo(200)
        val longest = harness.register("longest@example.com", "y".repeat(128))
        val hash = database.jdbc.sql("""select a."password" from "account" a join "user" u on u."id" = a."userId" where u."email" = ?""").param(longest.email)
            .query(String::class.java).single()
        assertThat(PasswordHash().verify("y".repeat(128), hash)).isTrue()
    }

    @Test
    fun `H9 a new password with an unpaired surrogate, a control character or U+FFFD is 400 and makes no account`() {
        val email = "h9@example.com"
        val token = harness.invite(email).token
        val uri = harness.startSetup(token)
        val before = harness.stored()
        for (password in listOf("a long passphrase \uD800", "\uDC00 a long passphrase", "a long\u0001passphrase", "a long\u007fpassphrase", "a long\u0085passphrase", "a long passphrase\uFFFD", "a long\tpassphrase")) {
            val answer = harness.finish(token, password, harness.code(uri))
            assertThat(answer.status).`as`(JsonWriter.write(password)).isEqualTo(400)
            assertThat(field(answer, "code")).isEqualTo("VALIDATION_ERROR")
            assertThat(field(answer, "message")).isEqualTo("[body.password] ${RegistrationConfig.NEW_PASSWORD_REASON}")
        }
        assertThat(harness.stored()).isEqualTo(before)
        assertThat(harness.users(email)).isZero()
        assertThat(harness.store.read(token, harness.clock.instant())?.record?.wrongCodes).isZero()
        // A pair is one character, so a password may hold any emoji.
        assertThat(harness.finish(token, "a long passphrase 🪐", harness.code(uri)).status).isEqualTo(200)
    }

    @Test
    fun `the owner's session cookie on any step changes nothing for the owner`() {
        val session = harness.fixtures.session(harness.owner.id)
        val cookie = harness.fixtures.sessionCookie(session)
        val ownerRows = {
            listOf("user" to "id", "account" to "userId", "twoFactor" to "userId", "session" to "userId").joinToString("\n") { (table, column) ->
                database.jdbc.sql("""select * from "$table" where "$column" = ? order by "id"""").param(harness.owner.id)
                    .query { r, _ -> (1..r.metaData.columnCount).joinToString("|") { "${r.getObject(it)}" } }.list().joinToString(";")
            }
        }
        val before = ownerRows()
        val email = "with-owner-cookie@example.com"
        val token = harness.invite(email).token
        assertThat(harness.check(token, cookie = cookie).status).isEqualTo(200)
        val started = harness.start(token, cookie = cookie)
        val uri = field(started, "totpURI")!!
        val finished = harness.finish(token, MEMBER_PASSWORD, harness.code(uri), cookie = cookie)
        assertThat(finished.status).isEqualTo(200)
        assertThat(field(finished, "email")).isEqualTo(email)
        for (answer in listOf(started, finished)) assertThat(answer.setCookies).isEmpty()
        assertThat(ownerRows()).isEqualTo(before)
    }

    @Test
    fun `H5 a cross-site, origin-less, wrong-host or navigating request is 403 before the invite is read, and spends no budget or limit (H4)`() {
        val token = harness.invite("origin@example.com").token
        val uri = harness.startSetup(token)
        val cookie = harness.fixtures.sessionCookie(harness.fixtures.session(harness.owner.id))
        val before = harness.stored()
        val limits = harness.rateLimitRows()
        for (path in STEPS) {
            val body = stepBody(path, token) + if (path == "/register/finish") mapOf("code" to harness.code(uri)) else emptyMap()
            for ((origin, sentCookie, code) in listOf(
                Triple("https://evil.example", null, "INVALID_ORIGIN"),
                Triple("http://localhost:5174", null, "INVALID_ORIGIN"),
                Triple(null, null, "MISSING_OR_NULL_ORIGIN"),
                Triple("null", null, "MISSING_OR_NULL_ORIGIN"),
                Triple("https://evil.example", cookie, "INVALID_ORIGIN"),
                Triple(null, cookie, "MISSING_OR_NULL_ORIGIN"),
            )) {
                val answer = harness.post(path, body, origin = origin, cookie = sentCookie)
                assertThat(answer.status).`as`("$path $origin").isEqualTo(403)
                assertThat(field(answer, "code")).`as`("$path $origin").isEqualTo(code)
            }
            val json = JsonWriter.write(body).toByteArray()
            val navigation = harness.app.raw().request(
                "POST",
                "/api/auth$path",
                listOf("Host: 127.0.0.1", "Content-Type: application/json", "Sec-Fetch-Site: cross-site", "Sec-Fetch-Mode: navigate", "X-Forwarded-For: 192.0.2.77"),
                json,
            )
            assertThat(navigation.status).`as`(path).isEqualTo(403)
            assertThat(field(navigation, "code")).isEqualTo("CROSS_SITE_NAVIGATION_LOGIN_BLOCKED")
            val wrongHost = harness.app.raw().request(
                "POST",
                "/api/auth$path",
                listOf("Host: evil.example", "Content-Type: application/json", "Origin: ${TestEnv.ORIGIN}", "X-Forwarded-For: 192.0.2.78"),
                json,
            )
            assertThat(wrongHost.status to field(wrongHost, "code")).`as`(path).isEqualTo(403 to "INVALID_ORIGIN")
        }
        assertThat(harness.stored()).isEqualTo(before)
        assertThat(harness.rateLimitRows()).isEqualTo(limits)
    }

    @Test
    fun `H3 bodies are JSON only, readable, identity-encoded and capped at 10240 bytes`() {
        val token = harness.invite("body@example.com").token
        LogCapture().use { logs ->
            for (path in STEPS) {
                val body = JsonWriter.write(stepBody(path, token))
                assertThat(harness.post(path, body, contentType = "text/plain").text).isEqualTo("""{"error":"Content-Type must be application/json."}""")
                assertThat(harness.post(path, "token=$token", contentType = "application/x-www-form-urlencoded").status).isEqualTo(415)
                assertThat(harness.post(path, stepBody(path, token) + ("password" to "x".repeat(11_000))).text).isEqualTo("""{"error":"Request body is too large."}""")
                val broken = harness.post(path, """{"token":""")
                assertThat(broken.status to broken.text).isEqualTo(400 to """{"error":"Request body must be valid JSON."}""")
            }
            for (headers in listOf(
                listOf("Content-Type: application/json; charset=latin1"),
                listOf("Content-Type: application/json", "Content-Encoding: bogus"),
                listOf("Content-Type: application/json", "Content-Encoding: gzip"),
            )) {
                val unread = harness.app.raw().request(
                    "POST",
                    "/api/auth/register/check",
                    listOf("Host: 127.0.0.1", "Origin: ${TestEnv.ORIGIN}", "X-Forwarded-For: 192.0.2.88") + headers,
                    JsonWriter.write(mapOf("token" to token)).toByteArray(),
                )
                assertThat(unread.status to unread.text).`as`(headers.toString()).isEqualTo(415 to """{"error":"The request could not be read."}""")
            }
            assertThat(logs.lines.filter { "Unhandled" in it || "failed" in it }).isEmpty()
        }
        assertThat(harness.check(token).status).isEqualTo(200)
    }

    @Test
    fun `each step takes 5 requests a minute from one client, an IPv6 client by its 64-bit prefix, counted per step`() {
        for ((index, path) in STEPS.withIndex()) {
            for ((label, ip) in listOf<Pair<String, (Int) -> String>>("IPv4" to { "203.0.113.${index + 1}" }, "IPv6" to { "2001:db8:${index + 1}::${it + 1}" })) {
                val statuses = (0 until 6).map { attempt ->
                    val answer = harness.post(path, stepBody(path, harness.fixtures.random.id()), ip = ip(attempt))
                    if (answer.status == 429) {
                        assertThat(answer.header("x-retry-after")).isEqualTo("60")
                        assertThat(answer.text).isEqualTo("""{"message":"Too many requests. Please try again later."}""")
                        // Better Auth's own 429, unlike the budget's.
                        assertThat(answer.header("content-type")).isEqualTo("application/json")
                    }
                    answer.status
                }
                assertThat(statuses).`as`("$path $label").containsExactly(401, 401, 401, 401, 401, 429)
            }
        }
        assertThat(harness.check(harness.fixtures.random.id(), ip = "203.0.113.9").status).isEqualTo(401)
        assertThat(harness.start(harness.fixtures.random.id(), ip = "203.0.113.1").status).isEqualTo(401)
        assertThat(harness.rateLimitKeys()).contains("203.0.113.1|/register/check", "2001:0db8:0001:0000:0000:0000:0000:0000|/register/check")
    }

    @Test
    fun `a client's per-step window is 60 s from its last allowed request`() {
        val ip = "203.0.113.200"
        val check = { harness.check(harness.fixtures.random.id(), ip = ip) }
        repeat(5) { assertThat(check().status).isEqualTo(401) }
        assertThat(check().header("x-retry-after")).isEqualTo("60")
        harness.clock.advance(Duration.ofSeconds(59))
        val still = check()
        assertThat(still.status to still.header("x-retry-after")).isEqualTo(429 to "1")
        harness.clock.advance(Duration.ofSeconds(1))
        assertThat(check().status).isEqualTo(401)
    }

    @Test
    fun `a finish password over 1024 UTF-16 units is 400 before the invite is read, and one at 1024 gets the step's PASSWORD_TOO_LONG`() {
        val token = harness.invite("password-cap@example.com").token
        val uri = harness.startSetup(token)
        val before = harness.stored()
        for (sent in listOf(token, harness.fixtures.random.id())) {
            val answer = harness.finish(sent, "x".repeat(RegistrationConfig.PASSWORD_CAP + 1), harness.code(uri))
            assertThat(answer.text).isEqualTo("""{"message":"[body.password] Too big: expected string to have <=1024 characters","code":"VALIDATION_ERROR"}""")
        }
        assertRefused(harness.finish(token, "x".repeat(RegistrationConfig.PASSWORD_CAP), harness.code(uri)), "PASSWORD_TOO_LONG", 400)
        assertRefused(harness.finish(harness.fixtures.random.id(), "x".repeat(RegistrationConfig.PASSWORD_CAP), harness.code(uri)), "INVALID_INVITE")
        assertThat(harness.stored()).isEqualTo(before)
    }

    companion object {
        private val MISSING = Any()
    }
}
