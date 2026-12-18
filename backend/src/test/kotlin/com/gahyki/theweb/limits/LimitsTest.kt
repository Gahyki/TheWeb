package com.gahyki.theweb.limits

import com.gahyki.theweb.crypto.RandomText
import com.gahyki.theweb.db.Db
import com.gahyki.theweb.db.Ids
import com.gahyki.theweb.http.BodyKind
import com.gahyki.theweb.http.ErrorFamily
import com.gahyki.theweb.http.Guard
import com.gahyki.theweb.http.Reply
import com.gahyki.theweb.http.RouteSpec
import com.gahyki.theweb.json.obj
import com.gahyki.theweb.support.MutableClock
import com.gahyki.theweb.support.TestApp
import com.gahyki.theweb.support.TestDatabase
import com.gahyki.theweb.support.TestEnv
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestInstance
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.jdbc.core.simple.JdbcClient
import org.springframework.jdbc.datasource.DataSourceTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.time.ZoneOffset
import java.util.concurrent.Callable
import java.util.concurrent.Executors

/** The TypeScript backend's budget cases, against a table where another instance can race each request. */
class BudgetUnitTest {
    private val now = Instant.parse("2026-12-13T00:00:30.700Z")
    private val clock = Clock.fixed(now, ZoneOffset.UTC)

    private class Row(val key: String, var count: Int, val lastRequest: Long)

    private class RacingTable(val race: String? = null) : SlotTable {
        val rows = ArrayList<Row>()
        val raced = HashSet<String>()
        val calls = ArrayList<String>()

        fun otherInstance(key: String): Boolean {
            if (!raced.add(key)) return false
            rows.add(Row(key, 1, 0))
            return true
        }

        override fun incrementBelow(key: String, max: Int): Boolean {
            calls.add("increment")
            val row = rows.firstOrNull { it.key == key && it.count < max }
            if (row != null) {
                row.count++
                return true
            }
            if (race == "after-update") otherInstance(key)
            return false
        }

        override fun count(key: String): Int? {
            calls.add("read")
            return rows.firstOrNull { it.key == key }?.count
        }

        override fun insert(key: String, count: Int, lastRequest: Long) {
            calls.add("insert")
            if (race == "before-create" && otherInstance(key)) throw IllegalStateException("duplicate key value violates unique constraint")
            rows.add(Row(key, count, lastRequest))
        }

        override fun decrement(key: String) {
            rows.firstOrNull { it.key == key && it.count > 0 }?.let { it.count-- }
        }
    }

    @Test
    fun `counts against a row another instance created after the update, or first`() {
        for (race in listOf("after-update", "before-create")) {
            val table = RacingTable(race)
            assertThat(WindowBudget(table, clock).take("/sign-in/email", Budget(20, 40))).isInstanceOf(WindowBudget.Result.Taken::class.java)
            assertThat(table.rows.map { it.count }).`as`(race).containsExactly(2, 2)
        }
    }

    @Test
    fun `a budget of 0 refuses every request`() {
        val minute = RacingTable()
        assertThat(WindowBudget(minute, clock).take("/sign-in/email", Budget(0, 5))).isEqualTo(WindowBudget.Result.Refused(30))
        assertThat(minute.rows).isEmpty()
        val hour = RacingTable()
        assertThat(WindowBudget(hour, clock).take("/sign-in/email", Budget(5, 0))).isEqualTo(WindowBudget.Result.Refused(3570))
        assertThat(hour.rows.map { it.count }).containsExactly(1)
    }

    private class MissedUpdate(val count: Int) : SlotTable {
        val calls = ArrayList<String>()
        override fun incrementBelow(key: String, max: Int): Boolean {
            calls.add("increment")
            check(calls.size <= 4) { "retried again" }
            return false
        }

        override fun count(key: String): Int {
            calls.add("read")
            return count
        }

        override fun insert(key: String, count: Int, lastRequest: Long) = error("no insert")
        override fun decrement(key: String) = Unit
    }

    @Test
    fun `a refused request in a full window makes one update and one read`() {
        val table = MissedUpdate(20)
        assertThat(WindowBudget(table, clock).take("/sign-in/email", Budget(20, 40))).isEqualTo(WindowBudget.Result.Refused(30))
        assertThat(table.calls).containsExactly("increment", "read")
    }

    @Test
    fun `a row that shows room after a missed update is tried once more, then refused`() {
        val table = MissedUpdate(0)
        assertThat(WindowBudget(table, clock).take("/sign-in/email", Budget(20, 40))).isEqualTo(WindowBudget.Result.Refused(30))
        assertThat(table.calls).containsExactly("increment", "read", "increment", "read")
    }

    @Test
    fun `a create that fails twice in a row is an error`() {
        var creates = 0
        val table = object : SlotTable {
            override fun incrementBelow(key: String, max: Int) = false
            override fun count(key: String): Int? = null
            override fun insert(key: String, count: Int, lastRequest: Long) {
                creates++
                if (creates <= 2) throw IllegalStateException("permission denied")
            }
            override fun decrement(key: String) = Unit
        }
        assertThatThrownBy { WindowBudget(table, clock).take("/sign-in/email", Budget(20, 40)) }.hasMessage("permission denied")
        assertThat(creates).isEqualTo(2)
    }

    @Test
    fun `each budget counts in its own rows, with lastRequest at the window's end`() {
        val table = RacingTable()
        val budget = WindowBudget(table, clock)
        val minuteEnd = Instant.parse("2026-12-13T00:01:00Z").toEpochMilli()
        val hourEnd = Instant.parse("2026-12-13T01:00:00Z").toEpochMilli()
        assertThat(budget.take("/register", Budget(1, 5))).isInstanceOf(WindowBudget.Result.Taken::class.java)
        assertThat(budget.take("/register", Budget(1, 5))).isEqualTo(WindowBudget.Result.Refused(30))
        assertThat(budget.take("/sign-in/email", Budget(1, 5))).isInstanceOf(WindowBudget.Result.Taken::class.java)
        assertThat(table.rows.map { Triple(it.key, it.count, it.lastRequest) }).containsExactly(
            Triple("global|/register|minute|$minuteEnd", 1, minuteEnd),
            Triple("global|/register|hour|$hourEnd", 1, hourEnd),
            Triple("global|/sign-in/email|minute|$minuteEnd", 1, minuteEnd),
            Triple("global|/sign-in/email|hour|$hourEnd", 1, hourEnd),
        )
    }

    @Test
    fun `the budgets are today's, plus the code-check budget`() {
        assertThat(Budget.SIGN_IN).isEqualTo(Budget(20, 40))
        assertThat(Budget.REGISTER).isEqualTo(Budget(10, 30))
        assertThat(Budget.CODE).isEqualTo(Budget(10, 60))
    }
}

@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class LimitsPostgresTest {
    private val database = TestDatabase.fresh()
    private val db = Db(JdbcClient.create(database.dataSource), TransactionTemplate(DataSourceTransactionManager(database.dataSource)))
    private val ids = Ids(RandomText())
    private val clock = MutableClock()

    @AfterAll
    fun drop() = database.close()

    private fun count(key: String): Int? = database.jdbc.sql("""select "count" from "rateLimit" where "key" = ?""").param(key).query(Int::class.java).optional().orElse(null)

    @Test
    fun `exactly the cap passes a budget in parallel, and a taken request can be given back`() {
        val budget = WindowBudget(JdbcSlotTable(db, ids), clock)
        val pool = Executors.newFixedThreadPool(10)
        val results = pool.invokeAll(List(10) { Callable { budget.take("/parallel", Budget(3, 100)) } }).map { it.get() }
        pool.shutdown()
        val taken = results.filterIsInstance<WindowBudget.Result.Taken>()
        assertThat(taken).hasSize(3)
        budget.giveBack(taken.first())
        assertThat(budget.take("/parallel", Budget(3, 100))).isInstanceOf(WindowBudget.Result.Taken::class.java)
        assertThat(budget.take("/parallel", Budget(3, 100))).isInstanceOf(WindowBudget.Result.Refused::class.java)
    }

    @Test
    fun `hourly slots take one per hour and give it back`() {
        val slots = HourlySlots(JdbcSlotTable(db, ids), clock)
        val slot = slots.take("sign-in-log|wrong-code", 1)
        assertThat(slot).isNotNull()
        assertThat(slots.take("sign-in-log|wrong-code", 1)).isNull()
        slots.giveBack(slot!!)
        assertThat(slots.take("sign-in-log|wrong-code", 1)).isNotNull()
        assertThat(slot.key).isEqualTo("sign-in-log|wrong-code|${Instant.parse("2026-12-13T01:00:00Z").toEpochMilli()}")
    }

    @Test
    fun `the per-IP limit is Better Auth's - 3 per 10 s, X-Retry-After from the last allowed request, and pruning`() {
        clock.set(Instant.parse("2026-12-13T02:00:00Z"))
        val limiter = PerIpLimiter(db, ids, clock)
        val key = PerIpLimiter.key("198.51.100.1", "/sign-in/email")
        database.jdbc.sql("""insert into "rateLimit" ("id", "key", "count", "lastRequest") values ('old', 'old|/x', 1, ?)""").param(clock.millis() - 61_000).update()
        repeat(3) {
            assertThat(limiter.consume(key, Duration.ofSeconds(10), 3)).isNull()
            clock.advance(Duration.ofSeconds(1))
        }
        assertThat(limiter.consume(key, Duration.ofSeconds(10), 3)).isEqualTo(9)
        assertThat(count(key)).isEqualTo(3)
        clock.advance(Duration.ofSeconds(9))
        assertThat(limiter.consume(key, Duration.ofSeconds(10), 3)).isNull()
        assertThat(count(key)).isEqualTo(1)
        assertThat(count("old|/x")).isNull()
    }

    @Test
    fun `parallel requests never pass more than the per-IP cap`() {
        clock.set(Instant.parse("2026-12-13T03:00:00Z"))
        val limiter = PerIpLimiter(db, ids, clock)
        val pool = Executors.newFixedThreadPool(12)
        val results = pool.invokeAll(List(12) { Callable { limiter.consume("203.0.113.5|/register/check", Duration.ofSeconds(60), 5) } }).map { it.get() }
        pool.shutdown()
        assertThat(results.count { it == null }).isEqualTo(5)
        assertThat(results.filterNotNull()).allMatch { it == 60L }
    }
}

/** A route keyed on the client IP, so a test can see which requests share a bucket. */
@TestConfiguration(proxyBeanMethods = false)
class IpRoute {
    @Bean
    fun limitedRoute(limiter: PerIpLimiter) = RouteSpec("GET", "/api/stub/limited", ErrorFamily.API, BodyKind.None, false, Guard.NONE) { call ->
        val retry = limiter.consume(PerIpLimiter.key(call.ip, "/stub"), Duration.ofSeconds(10), 3)
        if (retry == null) Reply.json(200, obj("ip" to call.ip)) else Reply.apiError(429, "Too many requests.").withHeader("X-Retry-After", retry.toString())
    }
}

class ClientIpHttpTest {
    @Test
    fun `H20 with hops 0, clients with different forwarded addresses share one bucket, with 1 each has its own`() {
        TestDatabase.fresh().use { database ->
            for ((hops, statuses) in listOf("0" to listOf(200, 200, 200, 429), "1" to listOf(200, 200, 200, 200))) {
                database.jdbc.sql("""delete from "rateLimit"""").update()
                TestApp.start(TestEnv.signIn(database, mapOf("TRUST_PROXY_HOPS" to hops)), IpRoute::class.java).use { app ->
                    val seen = (1..4).map { app.client().get("/api/stub/limited", mapOf("X-Forwarded-For" to "198.51.100.$it")).status }
                    assertThat(seen).`as`("hops $hops").isEqualTo(statuses)
                }
            }
        }
    }
}
