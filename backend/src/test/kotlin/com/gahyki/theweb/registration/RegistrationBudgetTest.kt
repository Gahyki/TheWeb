package com.gahyki.theweb.registration

import com.gahyki.theweb.events.EventKind
import com.gahyki.theweb.limits.Budget
import com.gahyki.theweb.limits.Budgets
import com.gahyki.theweb.limits.WindowBudget
import com.gahyki.theweb.registration.RegistrationHarness.Companion.assertApiJson
import com.gahyki.theweb.support.TestDatabase
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Primary
import java.time.Duration
import java.time.Instant
import java.util.concurrent.Callable
import java.util.concurrent.Executors

/** Register 3 a minute and 4 an hour; sign-in 2 a minute. */
@TestConfiguration(proxyBeanMethods = false)
class WithSmallRegisterBudget {
    @Bean
    @Primary
    fun smallRegisterBudget(): Budgets = Budgets(signIn = Budget(2, 100), register = Budget(3, 4))
}

/** Register 3 a minute and 100 an hour. */
@TestConfiguration(proxyBeanMethods = false)
class WithThreeAMinute {
    @Bean
    @Primary
    fun threeAMinute(): Budgets = Budgets(register = Budget(3, 100))
}

class RegistrationBudgetTest {
    private fun budgetRows(harness: RegistrationHarness): Map<String, Int> = harness.database.jdbc.sql(
        """select "key", "count" from "rateLimit" where "key" like 'global|%' order by "key"""",
    ).query { r, _ -> r.getString(1).split("|").let { "${it[1]} ${it[2]}" } to r.getInt(2) }.list().toMap()

    private fun random(harness: RegistrationHarness) = harness.fixtures.random.id()

    @Test
    fun `the budget caps the three steps together per minute, then per hour, apart from sign-in's, and a refusal makes no limit row`() {
        TestDatabase.fresh().use { database ->
            RegistrationHarness(database, WithSmallRegisterBudget::class.java).use { harness ->
                harness.clock.set(Instant.parse("2026-12-15T09:00:30.700Z"))
                assertThat(harness.check(random(harness)).status).isEqualTo(401)
                assertThat(harness.start(random(harness)).status).isEqualTo(401)
                assertThat(harness.finish(random(harness), MEMBER_PASSWORD, "123456").status).isEqualTo(401)
                val refusedIp = "192.0.2.50"
                val minute = harness.check(random(harness), ip = refusedIp)
                assertThat(minute.status).isEqualTo(429)
                assertThat(minute.header("x-retry-after")).isEqualTo("30")
                assertThat(minute.text).isEqualTo("""{"message":"Too many requests. Please try again later."}""")
                // Express wrote this 429, so it has Express's type, unlike Better Auth's per-IP one.
                assertApiJson(minute)
                assertThat(harness.rateLimitKeys()).noneMatch { it.startsWith(refusedIp) }
                assertThat(budgetRows(harness)).isEqualTo(mapOf("/register hour" to 3, "/register minute" to 3))
                // Sign-in's budget is counted in its own rows, untouched by register's.
                assertThat(harness.app.bean<WindowBudget>().take(WindowBudget.SIGN_IN, Budget(2, 100))).isInstanceOf(WindowBudget.Result.Taken::class.java)
                val event = harness.sink.events.last()
                assertThat(listOf(event.path, event.status, event.code, event.kind)).containsExactly("/register/check", 429, Registration.REGISTER_BUDGET, EventKind.COUNTED)

                harness.clock.advance(Duration.ofSeconds(60))
                assertThat(harness.finish(random(harness), MEMBER_PASSWORD, "123456").status).isEqualTo(401)
                val hour = harness.start(random(harness))
                assertThat(hour.status).isEqualTo(429)
                assertThat(hour.header("x-retry-after")).isEqualTo((60 * 60 - 90).toString())
                assertApiJson(hour)
            }
        }
    }

    @Test
    fun `the default budget is 10 a minute and 30 an hour, in the rows the docs' clean-up matches`() {
        TestDatabase.fresh().use { database ->
            val minuteEnd = Instant.parse("2026-12-15T00:01:00Z").toEpochMilli()
            val hourEnd = Instant.parse("2026-12-15T01:00:00Z").toEpochMilli()
            for ((key, count, end) in listOf(Triple("global|/register|minute|$minuteEnd", 9, minuteEnd), Triple("global|/register|hour|$hourEnd", 29, hourEnd))) {
                database.jdbc.sql("""insert into "rateLimit" ("id", "key", "count", "lastRequest") values (?, ?, ?, ?)""").params(key.takeLast(20), key, count, end).update()
            }
            RegistrationHarness(database).use { harness ->
                harness.clock.set(Instant.ofEpochMilli(minuteEnd - 30_000))
                assertThat(harness.check(random(harness)).status).isEqualTo(401)
                assertThat(harness.check(random(harness)).header("x-retry-after")).isEqualTo("30")
                harness.clock.advance(Duration.ofSeconds(60))
                assertThat(harness.check(random(harness)).header("x-retry-after")).isEqualTo((60 * 60 - 90).toString())
            }
        }
    }

    @Test
    fun `requests sent at once never get past the minute's budget`() {
        TestDatabase.fresh().use { database ->
            RegistrationHarness(database, WithThreeAMinute::class.java).use { harness ->
                harness.clock.set(Instant.parse("2030-01-01T12:00:30Z"))
                val pool = Executors.newFixedThreadPool(10)
                try {
                    val statuses = pool.invokeAll((1..10).map { index -> Callable { harness.check(random(harness), ip = "203.0.113.$index").status } })
                        .map { it.get() }.sorted()
                    assertThat(statuses).isEqualTo(listOf(401, 401, 401) + List(7) { 429 })
                } finally {
                    pool.shutdown()
                }
                assertThat(budgetRows(harness)).isEqualTo(mapOf("/register hour" to 3, "/register minute" to 3))
            }
        }
    }
}
