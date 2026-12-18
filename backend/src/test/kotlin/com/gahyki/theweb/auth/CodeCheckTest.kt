package com.gahyki.theweb.auth

import com.gahyki.theweb.auth.AuthHarness.Companion.TWO_FACTOR
import com.gahyki.theweb.auth.AuthHarness.Companion.cookiesOf
import com.gahyki.theweb.auth.AuthHarness.Companion.key
import com.gahyki.theweb.crypto.SecretBox
import com.gahyki.theweb.crypto.Totp
import com.gahyki.theweb.json.JsonWriter
import com.gahyki.theweb.support.Answer
import com.gahyki.theweb.support.Fixtures
import com.gahyki.theweb.support.LogCapture
import com.gahyki.theweb.support.TotpHelper
import org.assertj.core.api.Assertions.assertThat
import com.gahyki.theweb.validation.ConstantTime
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestInstance
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Primary
import java.sql.Timestamp
import java.time.Duration
import java.time.Instant
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/** The constant-time compare, counting its calls. */
class CountingCompare : CodeCompare {
    val calls = AtomicInteger()

    override fun same(stored: String, sent: String): Boolean = ConstantTime.equals(stored, sent).also { calls.incrementAndGet() }
}

@TestConfiguration(proxyBeanMethods = false)
class WithCountingCompare {
    @Bean
    @Primary
    fun countingCompare(): CountingCompare = CountingCompare()
}

@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class CodeCheckTest {
    private val harness = AuthHarness(configs = listOf(WithOpenAuthBudgets::class.java, WithCountingCompare::class.java))
    private val jdbc = harness.jdbc
    private val pool = Executors.newVirtualThreadPerTaskExecutor()
    private var people = 0

    @AfterAll
    fun stop() {
        pool.shutdownNow()
        harness.close()
    }

    private fun person(role: String = "member"): Fixtures.Person = harness.fixtures.person("code-${++people}@example.com", role)

    private fun row(person: Fixtures.Person) = harness.twoFactorRow(person.id)

    private fun setFailures(person: Fixtures.Person, count: Int, lockedUntil: Instant? = null) {
        jdbc.sql("""update "twoFactor" set "failedVerificationCount" = ?, "lockedUntil" = ? where "userId" = ?""")
            .params(listOf(count, lockedUntil?.let(Timestamp::from), person.id)).update()
    }

    private fun verify(step: String, code: String, path: String = SignInPaths.VERIFY_TOTP): Answer =
        harness.post(path, mapOf("code" to code), cookie = step)

    private fun stepNow(): Long = Totp.step(harness.clock.millis())

    private fun codeAt(person: Fixtures.Person, step: Long) = TotpHelper.code(person.totpSecret, step)

    /** How many tries a pending sign-in has used, from its attempts row. */
    private fun triesUsed(step: String): String? {
        val identifier = AuthHarness.tokenOf(step)
        return jdbc.sql("""select "value" from "verification" where "identifier" = ? order by "createdAt" desc limit 1""")
            .param("2fa-attempts-$identifier").query(String::class.java).optional().orElse(null)
    }

    private fun wrongBackupCode(person: Fixtures.Person): String = generateSequence(0) { it + 1 }.map { "wrong-${"%05d".format(it)}" }.first { it !in person.backupCodes }

    @Test
    fun `the 10th wrong code locks the account for 15 minutes, even against the right code, with no X-Retry-After`() {
        val person = person()
        for (tries in 1..10) {
            val (_, second, _) = harness.signIn(person, code = harness.wrongCode(person))
            assertThat(key(second)).`as`("try $tries").isEqualTo("401 INVALID_CODE")
        }
        val tenth = harness.clock.instant()
        assertThat(row(person)["failedVerificationCount"]).isEqualTo(10)
        assertThat((row(person)["lockedUntil"] as Timestamp).toInstant()).isEqualTo(tenth.plusSeconds(900).truncatedTo(java.time.temporal.ChronoUnit.MILLIS))
        val (_, locked, _) = harness.signIn(person)
        assertThat(locked.text).isEqualTo(
            """{"message":"Too many failed verification attempts. Your account is temporarily locked. Please try again later.","code":"ACCOUNT_TEMPORARILY_LOCKED"}""",
        )
        assertThat(locked.status).isEqualTo(429)
        assertThat(locked.header("x-retry-after")).isNull()
        assertThat(cookiesOf(locked)).doesNotContainKey(AuthHarness.SESSION)
    }

    @Test
    fun `H13 an ended lock and a wrong code count 1 with no lock, a right code clears the count`() {
        val person = person()
        setFailures(person, 10, harness.clock.instant().minusSeconds(60))
        assertThat(key(harness.signIn(person, code = harness.wrongCode(person)).second)).isEqualTo("401 INVALID_CODE")
        assertThat(row(person)["failedVerificationCount"]).isEqualTo(1)
        assertThat(row(person)["lockedUntil"]).isNull()
        setFailures(person, 9)
        assertThat(harness.signIn(person).second.status).isEqualTo(200)
        assertThat(row(person)["failedVerificationCount"]).isEqualTo(0)
        setFailures(person, 9)
        assertThat(harness.signIn(person, SignInPaths.VERIFY_BACKUP_CODE, person.backupCodes[0]).second.status).isEqualTo(200)
        assertThat(row(person)["failedVerificationCount"]).isEqualTo(0)
    }

    @Test
    fun `a count at 10 with no lock, as Better Auth can leave it, still lets the right codes in`() {
        val person = person()
        setFailures(person, 10)
        assertThat(harness.signIn(person).second.status).isEqualTo(200)
        assertThat(row(person)["failedVerificationCount"]).isEqualTo(0)
        assertThat(row(person)["lockedUntil"]).isNull()
        setFailures(person, 12)
        assertThat(harness.signIn(person, SignInPaths.VERIFY_BACKUP_CODE, person.backupCodes[0]).second.status).isEqualTo(200)
        assertThat(row(person)["failedVerificationCount"]).isEqualTo(0)
    }

    @Test
    fun `a count at 10 with no lock locks for 15 minutes at the next wrong code, as Better Auth does`() {
        val person = person()
        setFailures(person, 10)
        assertThat(key(harness.signIn(person, code = harness.wrongCode(person)).second)).isEqualTo("401 INVALID_CODE")
        assertThat(row(person)["failedVerificationCount"]).isEqualTo(11)
        val lockedUntil = (row(person)["lockedUntil"] as Timestamp).toInstant()
        assertThat(lockedUntil).isEqualTo(harness.clock.instant().plusSeconds(900).truncatedTo(java.time.temporal.ChronoUnit.MILLIS))
        assertThat(key(harness.signIn(person).second)).isEqualTo("429 ACCOUNT_TEMPORARILY_LOCKED")
        harness.clock.set(lockedUntil)
        assertThat(harness.signIn(person).second.status).isEqualTo(200)
        assertThat(row(person)["failedVerificationCount"]).isEqualTo(0)
    }

    @Test
    fun `H13 codes sent at once on a count at 10 with no lock check only one`() {
        val person = person()
        setFailures(person, 10)
        val steps = (1..4).map { harness.passwordStep(person) }
        val wrong = harness.wrongCode(person)
        val answers = queuedOnTheRow(person, steps) { step -> verify(step, wrong) }
        assertThat(answers.map(::key)).containsExactlyInAnyOrder(
            "401 INVALID_CODE",
            "429 ACCOUNT_TEMPORARILY_LOCKED",
            "429 ACCOUNT_TEMPORARILY_LOCKED",
            "429 ACCOUNT_TEMPORARILY_LOCKED",
        )
        assertThat(row(person)["failedVerificationCount"]).isEqualTo(11)
        assertThat(row(person)["lockedUntil"]).isNotNull()
    }

    @Test
    fun `an ended lock is lifted only while no other request has locked the account again`() {
        val person = person()
        val rows = harness.app.bean<AuthRows>()
        val id = twoFactorId(person)
        val now = harness.clock.instant()
        setFailures(person, 10, now.plusSeconds(600))
        rows.clearEndedLock(id, now)
        assertThat(row(person)["failedVerificationCount"]).isEqualTo(10)
        setFailures(person, 10, now)
        rows.clearEndedLock(id, now)
        assertThat(row(person)["failedVerificationCount"]).isEqualTo(0)
        assertThat(row(person)["lockedUntil"]).isNull()
    }

    @Test
    fun `wrong backup codes count toward the same lock, and an ended lock clears`() {
        val person = person()
        setFailures(person, 9)
        val wrong = wrongBackupCode(person)
        assertThat(key(harness.signIn(person, SignInPaths.VERIFY_BACKUP_CODE, wrong).second)).isEqualTo("401 INVALID_BACKUP_CODE")
        assertThat(row(person)["failedVerificationCount"]).isEqualTo(10)
        assertThat(key(harness.signIn(person, SignInPaths.VERIFY_BACKUP_CODE, wrong).second)).isEqualTo("429 ACCOUNT_TEMPORARILY_LOCKED")
        setFailures(person, 10, harness.clock.instant().minusSeconds(1))
        assertThat(key(harness.signIn(person, SignInPaths.VERIFY_BACKUP_CODE, wrong).second)).isEqualTo("401 INVALID_BACKUP_CODE")
        assertThat(row(person)["failedVerificationCount"]).isEqualTo(1)
        assertThat(row(person)["lockedUntil"]).isNull()
    }

    @Test
    fun `one pending sign-in allows 5 codes, the 6th ends it with 400 and clears its cookie`() {
        val person = person()
        val step = harness.passwordStep(person)
        repeat(5) { assertThat(key(verify(step, harness.wrongCode(person)))).`as`("try ${it + 1}").isEqualTo("401 INVALID_CODE") }
        assertThat(triesUsed(step)).isEqualTo("5")
        val sixth = verify(step, harness.wrongCode(person))
        assertThat(sixth.text).isEqualTo("""{"message":"Too many attempts. Please request a new code.","code":"TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE"}""")
        assertThat(sixth.status).isEqualTo(400)
        assertThat(sixth.setCookies).containsExactly("$TWO_FACTOR=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax")
        assertThat(key(verify(step, harness.freshCode(person)))).isEqualTo("401 INVALID_TWO_FACTOR_COOKIE")
        assertThat(row(person)["failedVerificationCount"]).isEqualTo(5)
    }

    @Test
    fun `a locked-out code uses no try`() {
        val person = person()
        setFailures(person, 3, harness.clock.instant().plusSeconds(60))
        val step = harness.passwordStep(person)
        repeat(7) { assertThat(key(verify(step, harness.wrongCode(person)))).isEqualTo("429 ACCOUNT_TEMPORARILY_LOCKED") }
        assertThat(triesUsed(step)).isEqualTo("0")
        harness.clock.advance(Duration.ofSeconds(61))
        assertThat(verify(step, harness.freshCode(person)).status).isEqualTo(200)
    }

    @Test
    fun `a pending sign-in ends after 600 seconds`() {
        val person = person()
        val step = harness.passwordStep(person)
        harness.clock.advance(Duration.ofSeconds(600))
        assertThat(key(verify(step, TotpHelper.code(person.totpSecret, harness.clock.instant())))).isEqualTo("401 INVALID_TWO_FACTOR_COOKIE")
    }

    @Test
    fun `codes sent at once on one pending sign-in, the losers don't count`() {
        val person = person()
        val step = harness.passwordStep(person)
        val wrong = harness.wrongCode(person)
        val answers = (1..3).map { pool.submit(Callable { verify(step, wrong) }) }.map { it.get(30, TimeUnit.SECONDS) }
        val keys = answers.map(::key)
        val counted = keys.count { it == "401 INVALID_CODE" }
        assertThat(counted).isPositive()
        assertThat(keys.filter { it != "401 INVALID_CODE" }).containsOnly("401 INVALID_TWO_FACTOR_COOKIE")
        assertThat(row(person)["failedVerificationCount"]).isEqualTo(counted)
    }

    @Test
    fun `wrong codes on separate pending sign-ins sent at once each answer INVALID_CODE`() {
        val person = person()
        val steps = (1..3).map { harness.passwordStep(person) }
        val wrong = harness.wrongCode(person)
        val answers = steps.map { step -> pool.submit(Callable { verify(step, wrong) }) }.map { it.get(30, TimeUnit.SECONDS) }
        assertThat(answers.map(::key)).containsOnly("401 INVALID_CODE")
        assertThat(row(person)["failedVerificationCount"]).isEqualTo(3)
    }

    @Test
    fun `H8 a code that isn't one is refused by its pattern and uses no try`() {
        val person = person()
        val step = harness.passwordStep(person)
        for ((path, code) in listOf(
            SignInPaths.VERIFY_BACKUP_CODE to "not-a-backup-code",
            SignInPaths.VERIFY_BACKUP_CODE to "abcde fghij",
            SignInPaths.VERIFY_TOTP to "12345",
            SignInPaths.VERIFY_TOTP to " 123456",
            SignInPaths.VERIFY_TOTP to "１２３４５６",
            SignInPaths.VERIFY_TOTP to "١٢٣٤٥٦",
        )) {
            val answer = verify(step, code, path)
            assertThat(key(answer)).`as`("$path $code").isEqualTo("400 VALIDATION_ERROR")
        }
        assertThat(verify(step, "not-a-backup-code", SignInPaths.VERIFY_BACKUP_CODE).text).isEqualTo(
            """{"message":"[body.code] Invalid string: must match pattern /^[A-Za-z0-9]{5}-[A-Za-z0-9]{5}$/","code":"VALIDATION_ERROR"}""",
        )
        val number = harness.post(SignInPaths.VERIFY_TOTP, """{"code":123456}""", cookie = step)
        assertThat(number.text).isEqualTo("""{"message":"[body.code] Invalid input: expected string, received number","code":"VALIDATION_ERROR"}""")
        assertThat(row(person)["failedVerificationCount"]).isEqualTo(0)
        assertThat(triesUsed(step)).isEqualTo("0")
    }

    @Test
    fun `H12 a TOTP code works once, its step must come after the last one accepted`() {
        val person = person()
        val now = stepNow()
        assertThat(harness.signIn(person, code = codeAt(person, now)).second.status).isEqualTo(200)
        assertThat(row(person)["lastAcceptedStep"]).isEqualTo(now)
        // The same code again, in the same step.
        assertThat(key(harness.signIn(person, code = codeAt(person, now)).second)).isEqualTo("401 INVALID_CODE")
        // A step before the last one accepted, still inside the window.
        assertThat(key(harness.signIn(person, code = codeAt(person, now - 1)).second)).isEqualTo("401 INVALID_CODE")
        // The next step, also inside the window, is new.
        assertThat(harness.signIn(person, code = codeAt(person, now + 1)).second.status).isEqualTo(200)
        assertThat(row(person)["lastAcceptedStep"]).isEqualTo(now + 1)
        assertThat(key(harness.signIn(person, code = codeAt(person, now + 1)).second)).isEqualTo("401 INVALID_CODE")
        // The right code cleared the two before it.
        assertThat(row(person)["failedVerificationCount"]).isEqualTo(1)
    }

    @Test
    fun `H12 the code a registration accepted can't sign in, the next one can`() {
        val person = person()
        val now = stepNow()
        // As registration's finish records it.
        jdbc.sql("""update "twoFactor" set "lastAcceptedStep" = ? where "userId" = ?""").params(now, person.id).update()
        assertThat(key(harness.signIn(person, code = codeAt(person, now)).second)).isEqualTo("401 INVALID_CODE")
        harness.clock.advance(Duration.ofSeconds(30))
        assertThat(harness.signIn(person, code = codeAt(person, now + 1)).second.status).isEqualTo(200)
    }

    @Test
    fun `the window is one step either side`() {
        val person = person()
        val now = stepNow()
        assertThat(key(harness.signIn(person, code = codeAt(person, now - 2)).second)).isEqualTo("401 INVALID_CODE")
        assertThat(key(harness.signIn(person, code = codeAt(person, now + 2)).second)).isEqualTo("401 INVALID_CODE")
        assertThat(harness.signIn(person, code = codeAt(person, now - 1)).second.status).isEqualTo(200)
    }

    @Test
    fun `H13 parallel codes queue for the account's slot, and none past the 10th is checked`() {
        val person = person()
        setFailures(person, 8)
        val steps = (1..4).map { harness.passwordStep(person) }
        val wrong = harness.wrongCode(person)
        val before = codeBudget()
        val answers = queuedOnTheRow(person, steps) { step -> verify(step, wrong) }
        assertThat(answers.map(::key)).containsExactlyInAnyOrder(
            "401 INVALID_CODE",
            "401 INVALID_CODE",
            "429 ACCOUNT_TEMPORARILY_LOCKED",
            "429 ACCOUNT_TEMPORARILY_LOCKED",
        )
        assertThat(row(person)["failedVerificationCount"]).isEqualTo(10)
        assertThat(row(person)["lockedUntil"]).isNotNull()
        // A refused slot gave its try and its code-check budget back.
        assertThat(steps.map(::triesUsed)).containsExactlyInAnyOrder("1", "1", "0", "0")
        assertThat(codeBudget() - before).isEqualTo(2)
    }

    @Test
    fun `H13 20 wrong codes over 4 pending sign-ins check at most 10`() {
        val person = person()
        val steps = (1..4).map { harness.passwordStep(person) }
        val wrong = harness.wrongCode(person)
        val answers = steps.map { step -> pool.submit(Callable { (1..5).map { verify(step, wrong) } }) }.flatMap { it.get(60, TimeUnit.SECONDS) }
        val keys = answers.map(::key)
        assertThat(keys.count { it == "401 INVALID_CODE" }).isEqualTo(10)
        assertThat(keys.filter { it != "401 INVALID_CODE" }).hasSize(10).containsOnly("429 ACCOUNT_TEMPORARILY_LOCKED")
        assertThat(row(person)["failedVerificationCount"]).isEqualTo(10)
        assertThat(row(person)["lockedUntil"]).isNotNull()
    }

    @Test
    fun `a backup code another request used first answers 409 and uses its try`() {
        val person = person()
        val step = harness.passwordStep(person)
        val id = twoFactorId(person)
        val answer = harness.database.dataSource.connection.use { holder ->
            holder.autoCommit = false
            holder.prepareStatement("""select 1 from "twoFactor" where "id" = ? for update""").use {
                it.setString(1, id)
                it.executeQuery().close()
            }
            val sent = pool.submit(Callable { verify(step, person.backupCodes[0], SignInPaths.VERIFY_BACKUP_CODE) })
            awaitLockWaiters(1)
            holder.prepareStatement("""update "twoFactor" set "backupCodes" = ? where "id" = ?""").use {
                it.setString(1, harness.fixtures.box.encrypt(JsonWriter.write(person.backupCodes.drop(1))))
                it.setString(2, id)
                it.executeUpdate()
            }
            holder.commit()
            sent.get(30, TimeUnit.SECONDS)
        }
        assertThat(answer.text).isEqualTo("""{"message":"Failed to verify backup code. Please try again."}""")
        assertThat(answer.status).isEqualTo(409)
        assertThat(triesUsed(step)).isNull()
    }

    @Test
    fun `H10 the route compares a backup code with every stored code, right or wrong`() {
        val person = person()
        val calls = harness.app.bean<CountingCompare>().calls
        assertThat(person.backupCodes).hasSize(10)
        calls.set(0)
        assertThat(key(harness.signIn(person, SignInPaths.VERIFY_BACKUP_CODE, wrongBackupCode(person)).second)).isEqualTo("401 INVALID_BACKUP_CODE")
        assertThat(calls.get()).isEqualTo(10)
        // The first stored code: a compare that stops at the first match would make one call.
        calls.set(0)
        assertThat(harness.signIn(person, SignInPaths.VERIFY_BACKUP_CODE, person.backupCodes[0]).second.status).isEqualTo(200)
        assertThat(calls.get()).isEqualTo(10)
        // The last one, with nine left.
        calls.set(0)
        assertThat(harness.signIn(person, SignInPaths.VERIFY_BACKUP_CODE, person.backupCodes[9]).second.status).isEqualTo(200)
        assertThat(calls.get()).isEqualTo(9)
    }

    private data class Unreadable(val role: String, val line: String, val path: String, val columns: List<String>)

    @Test
    fun `a secret this BETTER_AUTH_SECRET can't read answers 500 with an empty body, logs one line by role, and costs nothing`() {
        val other = SecretBox("not-the-secret-this-server-runs-with-0123456789")
        val both = listOf("secret", "backupCodes")
        val cases = listOf(
            Unreadable("owner", CodeCheckRoutes.UNREADABLE_OWNER, SignInPaths.VERIFY_TOTP, listOf("secret")),
            Unreadable("member", CodeCheckRoutes.UNREADABLE_MEMBER, SignInPaths.VERIFY_TOTP, listOf("secret")),
            Unreadable("premium", CodeCheckRoutes.UNREADABLE_PREMIUM, SignInPaths.VERIFY_BACKUP_CODE, both),
            Unreadable("member", CodeCheckRoutes.UNREADABLE_MEMBER, SignInPaths.VERIFY_BACKUP_CODE, both),
            Unreadable("owner", CodeCheckRoutes.UNREADABLE_OWNER, SignInPaths.VERIFY_BACKUP_CODE, both),
            // Only the backup-code list unreadable: the TOTP secret's line would point at the wrong fix.
            Unreadable("owner", CodeCheckRoutes.UNREADABLE_BACKUP_CODES, SignInPaths.VERIFY_BACKUP_CODE, listOf("backupCodes")),
            Unreadable("member", CodeCheckRoutes.UNREADABLE_BACKUP_CODES, SignInPaths.VERIFY_BACKUP_CODE, listOf("backupCodes")),
        )
        jdbc.sql("""drop index if exists "user_one_owner_idx"""").update()
        for ((role, line, path, columns) in cases) {
            val person = person(role)
            for (column in columns) {
                val plain = if (column == "secret") person.totpSecret else JsonWriter.write(person.backupCodes)
                jdbc.sql("""update "twoFactor" set "$column" = ? where "userId" = ?""").params(other.encrypt(plain), person.id).update()
            }
            val step = harness.passwordStep(person)
            val budgetRows = { jdbc.sql("""select coalesce(sum("count"), 0) from "rateLimit" where "key" like 'global|/two-factor|%'""").query(Int::class.java).single() }
            val budgets = budgetRows()
            LogCapture().use { logs ->
                repeat(11) {
                    val code = if (path == SignInPaths.VERIFY_TOTP) harness.freshCode(person) else person.backupCodes[0]
                    val answer = verify(step, code, path)
                    assertThat(answer.status).`as`("$role $path").isEqualTo(500)
                    assertThat(answer.body).isEmpty()
                }
                assertThat(logs.count(line)).`as`("$role $path").isEqualTo(11)
                assertThat(logs.lines.filter { it.startsWith("Sign-in: BETTER_AUTH_SECRET") }).hasSize(11)
                assertThat(logs.contains("Unhandled API error.")).isFalse()
            }
            assertThat(row(person)["failedVerificationCount"]).isEqualTo(0)
            assertThat(triesUsed(step)).isEqualTo("0")
            assertThat(budgetRows()).isEqualTo(budgets)
        }
    }

    @Test
    fun `a secret in the BETTER_AUTH_SECRETS envelope is unreadable too`() {
        val person = person()
        jdbc.sql("""update "twoFactor" set "secret" = ? where "userId" = ?""").params("\$ba\$1\$" + harness.fixtures.box.encrypt(person.totpSecret), person.id).update()
        LogCapture().use { logs ->
            val answer = harness.signIn(person).second
            assertThat(answer.status).isEqualTo(500)
            assertThat(logs.count(CodeCheckRoutes.UNREADABLE_MEMBER)).isEqualTo(1)
        }
    }

    @Test
    fun `a right or wrong code logs no line`() {
        val person = person()
        LogCapture().use { logs ->
            assertThat(harness.signIn(person, code = harness.wrongCode(person)).second.status).isEqualTo(401)
            assertThat(harness.signIn(person).second.status).isEqualTo(200)
            assertThat(logs.lines.filter { it.startsWith("Sign-in:") || it.startsWith("Unhandled") }).isEmpty()
        }
    }

    @Test
    fun `the password step's cookie only works for its own account`() {
        val one = person()
        val two = person()
        val step = harness.passwordStep(one)
        assertThat(key(verify(step, harness.freshCode(two)))).isEqualTo("401 INVALID_CODE")
        assertThat(verify(step, harness.freshCode(one)).status).isEqualTo(200)
    }

    @Test
    fun `every backup code an account is given passes the route's pattern`() {
        val person = person()
        for (code in person.backupCodes) {
            assertThat(code).matches(com.gahyki.theweb.validation.Patterns.BACKUP_CODE.toPattern())
        }
        assertThat(harness.signIn(person, SignInPaths.VERIFY_BACKUP_CODE, person.backupCodes.last()).second.status).isEqualTo(200)
    }

    @Test
    fun `the docs quote each unreadable-secret line as the logs show it`() {
        val docs = com.gahyki.theweb.support.Repo.root.resolve("docs/owner-sign-in.md").toFile().readText()
        for (line in listOf(CodeCheckRoutes.UNREADABLE_OWNER, CodeCheckRoutes.UNREADABLE_MEMBER, CodeCheckRoutes.UNREADABLE_PREMIUM)) {
            assertThat(docs).contains("\"${line.substringBefore(';')}\"")
        }
    }

    @Test
    fun `an unconfirmed TOTP secret signs nobody in while the account keeps two-factor on, and backup codes still work`() {
        val person = person()
        // As owner:reset leaves the row until the new code is confirmed.
        jdbc.sql("""update "twoFactor" set "verified" = false where "userId" = ?""").param(person.id).update()
        val (first, second, _) = harness.signIn(person)
        assertThat(first.text).isEqualTo("""{"twoFactorRedirect":true,"twoFactorMethods":[]}""")
        assertThat(second.text).isEqualTo("""{"message":"TOTP not enabled","code":"TOTP_NOT_ENABLED"}""")
        assertThat(second.status).isEqualTo(400)
        assertThat(harness.signIn(person, SignInPaths.VERIFY_BACKUP_CODE, person.backupCodes[0]).second.status).isEqualTo(200)
    }

    @Test
    fun `a right code whose pending sign-in another request ended makes no session and clears the cookie`() {
        val person = person()
        val step = harness.passwordStep(person)
        val code = harness.freshCode(person)
        val answer = queuedOnTheRow(person, listOf(step), whileQueued = {
            jdbc.sql("""delete from "verification" where "identifier" = ?""").param(AuthHarness.tokenOf(step)).update()
        }) { verify(it, code) }.single()
        assertThat(key(answer)).isEqualTo("401 INVALID_TWO_FACTOR_COOKIE")
        assertThat(answer.setCookies).containsExactly("$TWO_FACTOR=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax")
        assertThat(jdbc.sql("""select count(*) from "session" where "userId" = ?""").param(person.id).query(Int::class.java).single()).isZero()
    }

    @Test
    fun `a right code ends its pending sign-in, older rows of the same name included`() {
        val person = person()
        val step = harness.passwordStep(person)
        val identifier = AuthHarness.tokenOf(step)
        val now = harness.clock.instant()
        jdbc.sql(
            """insert into "verification" ("id", "identifier", "value", "expiresAt", "createdAt", "updatedAt") values ('older-pending', ?, ?, ?, ?, ?)""",
        ).params(identifier, person.id, Timestamp.from(now.plusSeconds(300)), Timestamp.from(now.minusSeconds(1)), Timestamp.from(now.minusSeconds(1))).update()
        assertThat(verify(step, harness.freshCode(person)).status).isEqualTo(200)
        assertThat(jdbc.sql("""select count(*) from "verification" where "identifier" = ?""").param(identifier).query(Int::class.java).single()).isZero()
    }

    @Test
    fun `expired verification rows of any kind are pruned at most once a minute`() {
        val person = person()
        val expired = { name: String ->
            val now = harness.clock.instant()
            jdbc.sql(
                """insert into "verification" ("id", "identifier", "value", "expiresAt", "createdAt", "updatedAt") values (?, ?, 'x', ?, ?, ?)""",
            ).params(name, name, Timestamp.from(now.minusSeconds(1)), Timestamp.from(now.minusSeconds(601)), Timestamp.from(now.minusSeconds(601))).update()
        }
        val left = { name: String -> jdbc.sql("""select count(*) from "verification" where "id" = ?""").param(name).query(Int::class.java).single() }
        harness.clock.advance(Duration.ofSeconds(61))
        expired("prune-a")
        assertThat(key(verify(harness.passwordStep(person), harness.wrongCode(person)))).isEqualTo("401 INVALID_CODE")
        assertThat(left("prune-a")).isZero()
        expired("prune-b")
        assertThat(key(verify(harness.passwordStep(person), harness.wrongCode(person)))).isEqualTo("401 INVALID_CODE")
        assertThat(left("prune-b")).isEqualTo(1)
        harness.clock.advance(Duration.ofSeconds(60))
        assertThat(key(verify(harness.passwordStep(person), harness.wrongCode(person)))).isEqualTo("401 INVALID_CODE")
        assertThat(left("prune-b")).isZero()
    }

    private fun twoFactorId(person: Fixtures.Person): String =
        jdbc.sql("""select "id" from "twoFactor" where "userId" = ?""").param(person.id).query(String::class.java).single()

    /** The code-check budget's count in the current minute. */
    private fun codeBudget(): Int {
        val minuteEnd = (Math.floorDiv(harness.clock.millis(), 60_000L) + 1) * 60_000L
        return jdbc.sql("""select coalesce(sum("count"), 0) from "rateLimit" where "key" = ?""").param("global|/two-factor|minute|$minuteEnd").query(Int::class.java).single()
    }

    /**
     * Sends one request per step while the account's twoFactor row is locked, waits until each
     * waits for the account's slot, runs `whileQueued`, then lets them go.
     */
    private fun queuedOnTheRow(person: Fixtures.Person, steps: List<String>, whileQueued: () -> Unit = {}, send: (String) -> Answer): List<Answer> =
        harness.database.dataSource.connection.use { holder ->
            holder.autoCommit = false
            holder.prepareStatement("""select 1 from "twoFactor" where "id" = ? for update""").use {
                it.setString(1, twoFactorId(person))
                it.executeQuery().close()
            }
            val sent = steps.map { step -> pool.submit(Callable { send(step) }) }
            awaitLockWaiters(steps.size)
            whileQueued()
            holder.commit()
            sent.map { it.get(30, TimeUnit.SECONDS) }
        }

    /** Waits until `count` code checks wait for the account's slot behind a row lock. */
    private fun awaitLockWaiters(count: Int) {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20)
        while (true) {
            val waiting = jdbc.sql(
                """select count(*) from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'
                   and query like '%"failedVerificationCount" + 1%'""",
            ).query(Int::class.java).single()
            if (waiting >= count) return
            check(System.nanoTime() < deadline) { "Only $waiting requests waited on the row lock." }
            Thread.sleep(20)
        }
    }
}
