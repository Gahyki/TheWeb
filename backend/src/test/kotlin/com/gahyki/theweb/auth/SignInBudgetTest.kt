package com.gahyki.theweb.auth

import com.gahyki.theweb.auth.AuthHarness.Companion.key
import com.gahyki.theweb.support.Answer
import com.gahyki.theweb.support.TestClock
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import java.time.Duration
import java.time.Instant
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** The global sign-in budget and the code-check budget, each on its own app. */
class SignInBudgetTest {
    private val pool = Executors.newVirtualThreadPerTaskExecutor()

    private fun AuthHarness.attempt(ip: String, cookie: String? = null) =
        post(SignInPaths.SIGN_IN, mapOf("email" to "owner@example.com", "password" to "not the password"), cookie = cookie, ip = ip)

    private fun AuthHarness.limitRow(key: String) =
        jdbc.sql("""select count(*) from "rateLimit" where "key" = ?""").param(key).query(Int::class.java).single() > 0

    private fun AuthHarness.events(code: String) =
        jdbc.sql("""select coalesce(sum("count"), 0) from "authEvent" where "code" = ?""").param(code).query(Int::class.java).single()

    @Test
    fun `caps sign-in requests per minute, then per hour, across clients`() {
        AuthHarness(configs = listOf(WithSignInBudgetOf4::class.java)).use { harness ->
            harness.fixtures.owner()
            assertThat(harness.clock.instant()).isEqualTo(TestClock.START)
            // Other auth requests don't spend it.
            assertThat(harness.post(SignInPaths.SIGN_OUT, cookie = "${AuthHarness.SESSION}=x").status).isEqualTo(200)
            assertThat(harness.post(SignInPaths.VERIFY_TOTP, mapOf("code" to "123456"), cookie = "${AuthHarness.TWO_FACTOR}=x").status).isEqualTo(401)
            assertThat(harness.post(SignInPaths.VERIFY_BACKUP_CODE, mapOf("code" to "abcde-fghij"), cookie = "${AuthHarness.TWO_FACTOR}=x").status).isEqualTo(401)
            assertThat(harness.getSession("${AuthHarness.SESSION}=x").status).isEqualTo(200)
            repeat(3) { assertThat(harness.attempt("198.51.100.1").status).isEqualTo(401) }
            val perIp = harness.attempt("198.51.100.1")
            assertThat(perIp.status).isEqualTo(429)
            assertThat(perIp.header("x-retry-after")).isEqualTo("10")
            val minute = harness.attempt("198.51.100.2")
            assertThat(minute.status).isEqualTo(429)
            assertThat(minute.header("x-retry-after")).isEqualTo("30")
            assertThat(minute.text).isEqualTo(perIp.text)
            // The budget's 429 was Express's today, the per-IP one Better Auth's.
            assertThat(minute.header("content-type")).isEqualTo("application/json;charset=utf-8")
            assertThat(perIp.header("content-type")).isEqualTo("application/json")
            assertThat(harness.limitRow("198.51.100.2|/sign-in/email")).isFalse()
            assertThat(harness.attempt("198.51.100.4", "${AuthHarness.SESSION}=x").status).isEqualTo(429)
            assertThat(harness.events("SIGN_IN_BUDGET")).isEqualTo(2)

            // Past the per-IP limit's longest window, so its clean-up runs; the hour's count must survive it.
            harness.clock.advance(Duration.ofMinutes(2))
            assertThat(harness.attempt("198.51.100.1").status).isEqualTo(401)
            assertThat(harness.attempt("198.51.100.2").status).isEqualTo(401)
            val hour = harness.attempt("198.51.100.3")
            assertThat(hour.status).isEqualTo(429)
            assertThat(hour.header("x-retry-after")).isEqualTo((60 * 60 - 150).toString())
            harness.clock.advance(Duration.ofMinutes(60))
            assertThat(harness.attempt("198.51.100.3").status).isEqualTo(401)
        }
    }

    @Test
    fun `the default budget is 20 a minute and 40 an hour, in the rows the docs' clean-up matches, and its cap holds under a race`() {
        AuthHarness(configs = emptyList()).use { harness ->
            val minuteEnd = Instant.parse("2026-12-13T00:01:00Z").toEpochMilli()
            val hourEnd = Instant.parse("2026-12-13T01:00:00Z").toEpochMilli()
            for ((key, count, end) in listOf(
                Triple("global|/sign-in/email|minute|$minuteEnd", 19, minuteEnd),
                Triple("global|/sign-in/email|hour|$hourEnd", 39, hourEnd),
            )) {
                harness.jdbc.sql("""insert into "rateLimit" ("id", "key", "count", "lastRequest") values (?, ?, ?, ?)""").params(key, key, count, end).update()
            }
            harness.clock.set(Instant.ofEpochMilli(minuteEnd - 30_000))
            assertThat(harness.attempt(harness.nextIp()).status).isEqualTo(401)
            assertThat(harness.attempt(harness.nextIp()).header("x-retry-after")).isEqualTo("30")
            harness.clock.advance(Duration.ofSeconds(60))
            assertThat(harness.attempt(harness.nextIp()).header("x-retry-after")).isEqualTo((60 * 60 - 90).toString())

            harness.clock.set(Instant.parse("2030-01-01T00:00:10Z"))
            val answers = (1..30).map { pool.submit(Callable { harness.attempt(harness.nextIp()) }) }.map { it.get(60, TimeUnit.SECONDS) }
            assertThat(answers.count { it.status == 401 }).isEqualTo(20)
            assertThat(answers.count { it.status == 429 }).isEqualTo(10)
        }
    }

    @Test
    fun `H14 the code-check budget lets exactly its cap through when wrong codes race, and gives the rest their tries back`() {
        AuthHarness(configs = listOf(WithCodeBudgetOf3::class.java)).use { harness ->
            val people = (1..5).map { harness.fixtures.person("budget-$it@example.com") }
            val steps = people.map { harness.passwordStep(it) }
            val answers: List<Answer> = people.zip(steps).map { (person, step) ->
                pool.submit(Callable { harness.post(SignInPaths.VERIFY_TOTP, mapOf("code" to harness.wrongCode(person)), cookie = step) })
            }.map { it.get(30, TimeUnit.SECONDS) }
            assertThat(answers.map { it.status }).containsExactlyInAnyOrder(401, 401, 401, 429, 429)
            for (refused in answers.filter { it.status == 429 }) {
                assertThat(refused.text).isEqualTo("""{"message":"Too many requests. Please try again later."}""")
                assertThat(refused.header("x-retry-after")).isNotNull()
            }
            assertThat(answers.filter { it.status == 401 }.map(::key)).containsOnly("401 INVALID_CODE")
            val failures = people.map { harness.twoFactorRow(it.id)["failedVerificationCount"] as Int }
            assertThat(failures.sorted()).containsExactly(0, 0, 1, 1, 1)
            val tries = steps.map { harness.triesUsed(it) ?: "gone" }
            assertThat(tries.sorted()).containsExactly("0", "0", "1", "1", "1")
            assertThat(harness.events("CODE_BUDGET")).isEqualTo(2)
        }
    }

    @Test
    fun `H14 a right code gives its budget slot back`() {
        AuthHarness(configs = listOf(WithCodeBudgetOf3::class.java)).use { harness ->
            val people = (1..5).map { harness.fixtures.person("right-$it@example.com") }
            // Each right code advances the clock a step; the budget's minute has to stay the same.
            harness.clock.set(Instant.parse("2026-12-13T00:00:00Z"))
            for (person in people) {
                val step = harness.passwordStep(person)
                val code = com.gahyki.theweb.support.TotpHelper.code(person.totpSecret, harness.clock.instant())
                assertThat(harness.post(SignInPaths.VERIFY_TOTP, mapOf("code" to code), cookie = step).status).isEqualTo(200)
            }
            val wrong = (1..4).map { harness.post(SignInPaths.VERIFY_TOTP, mapOf("code" to harness.wrongCode(people[0])), cookie = harness.passwordStep(people[0])) }
            assertThat(wrong.map(::key)).containsExactly("401 INVALID_CODE", "401 INVALID_CODE", "401 INVALID_CODE", "429 null")
        }
    }

    private fun AuthHarness.triesUsed(step: String): String? = jdbc.sql(
        """select "value" from "verification" where "identifier" = ? order by "createdAt" desc limit 1""",
    ).param("2fa-attempts-" + AuthHarness.tokenOf(step)).query(String::class.java).optional().orElse(null)
}
