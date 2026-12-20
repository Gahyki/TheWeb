package com.gahyki.theweb.limits

import com.gahyki.theweb.db.Db
import com.gahyki.theweb.db.Ids
import com.gahyki.theweb.http.ClientIp
import com.gahyki.theweb.http.ErrorFamily
import com.gahyki.theweb.http.Reply
import com.gahyki.theweb.json.obj
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import org.springframework.dao.DataIntegrityViolationException
import java.time.Clock
import java.time.Duration

/** The 429 of every budget and per-IP limit, in the family that answered it before. */
fun tooManyRequests(retryAfterSeconds: Long, family: ErrorFamily): Reply =
    Reply.json(429, obj("message" to "Too many requests. Please try again later."), family).withHeader("X-Retry-After", retryAfterSeconds.toString())

/** The rows of Better Auth's "rateLimit" table that counts are kept in. */
interface SlotTable {
    /** `count = count + 1 where key = ? and count < max`; whether a row changed. */
    fun incrementBelow(key: String, max: Int): Boolean

    fun count(key: String): Int?

    /** Throws when the key exists already. */
    fun insert(key: String, count: Int, lastRequest: Long)

    /** `count = count - 1 where key = ? and count > 0`. */
    fun decrement(key: String)
}

class JdbcSlotTable(private val db: Db, private val ids: Ids) : SlotTable {
    override fun incrementBelow(key: String, max: Int): Boolean =
        db.jdbc.sql("""update "rateLimit" set "count" = "count" + 1 where "key" = ? and "count" < ?""").params(key, max).update() > 0

    override fun count(key: String): Int? =
        db.jdbc.sql("""select "count" from "rateLimit" where "key" = ?""").param(key).query(Int::class.java).optional().orElse(null)

    override fun insert(key: String, count: Int, lastRequest: Long) {
        db.jdbc.sql("""insert into "rateLimit" ("id", "key", "count", "lastRequest") values (?, ?, ?, ?)""")
            .params(ids.next(), key, count, lastRequest).update()
    }

    override fun decrement(key: String) {
        db.jdbc.sql("""update "rateLimit" set "count" = "count" - 1 where "key" = ? and "count" > 0""").param(key).update()
    }
}

/** A slot as the TypeScript backend took one: count up below `max`; else read, retry once, or create the row. */
object Slots {
    fun take(table: SlotTable, key: String, max: Int, end: Long, retried: Boolean = false): Boolean {
        if (max < 1) return false
        if (table.incrementBelow(key, max)) return true
        val count = table.count(key)
        if (count != null) {
            // Another instance may have made the row since the update; count against it if it has room.
            return !retried && count < max && take(table, key, max, end, true)
        }
        return try {
            table.insert(key, 1, end)
            true
        } catch (error: RuntimeException) {
            if (retried) throw error
            take(table, key, max, end, true)
        }
    }
}

data class Budget(val perMinute: Int, val perHour: Int) {
    companion object {
        /** So a flood can't run enough password checks to use up Hobby's CPU allowance. */
        val SIGN_IN = Budget(20, 40)

        /** One count for the three register steps. */
        val REGISTER = Budget(10, 30)

        /** Wrong codes across every account, so parallel guesses can't pass the per-account lock. */
        val CODE = Budget(10, 60)
    }
}

/**
 * Global fixed-window budgets in "rateLimit": keys `global|<name>|minute|<minuteEndMs>` and
 * `global|<name>|hour|<hourEndMs>`, with lastRequest = the window's end so Better Auth prunes a
 * row only once its window is over. The hour is spent only by requests the minute lets through.
 */
class WindowBudget(private val table: SlotTable, private val clock: Clock) {
    sealed interface Result {
        data class Taken(val keys: List<String>) : Result

        data class Refused(val retryAfterSeconds: Long) : Result
    }

    fun take(name: String, budget: Budget): Result {
        val now = clock.millis()
        val minuteEnd = windowEnd(now, MINUTE)
        val hourEnd = windowEnd(now, HOUR)
        val minuteKey = "global|$name|minute|$minuteEnd"
        val hourKey = "global|$name|hour|$hourEnd"
        if (!Slots.take(table, minuteKey, budget.perMinute, minuteEnd)) return Result.Refused(secondsUntil(minuteEnd, now))
        if (!Slots.take(table, hourKey, budget.perHour, hourEnd)) return Result.Refused(secondsUntil(hourEnd, now))
        return Result.Taken(listOf(minuteKey, hourKey))
    }

    /** Gives a taken request back to both windows. */
    fun giveBack(taken: Result.Taken) {
        for (key in taken.keys) table.decrement(key)
    }

    companion object {
        const val MINUTE = 60_000L
        const val HOUR = 60 * MINUTE
        const val SIGN_IN = "/sign-in/email"
        const val REGISTER = "/register"
        const val CODE = "/two-factor"

        /** The end of the clock window of `length` ms that `now` is in. */
        fun windowEnd(now: Long, length: Long): Long = (Math.floorDiv(now, length) + 1) * length

        /** The whole seconds left until `end`, rounded up, for a Retry-After. */
        fun secondsUntil(end: Long, now: Long): Long = Math.ceilDiv(end - now, 1000L)
    }
}

/** One count per clock hour, e.g. `sign-in-log|wrong-code|<hourEndMs>`. */
class HourlySlots(private val table: SlotTable, private val clock: Clock) {
    data class Slot(val key: String)

    fun take(name: String, max: Int): Slot? {
        val hourEnd = WindowBudget.windowEnd(clock.millis(), WindowBudget.HOUR)
        val key = "$name|$hourEnd"
        return if (Slots.take(table, key, max, hourEnd)) Slot(key) else null
    }

    fun giveBack(slot: Slot) {
        table.decrement(slot.key)
    }
}

/**
 * Better Auth's per-IP limiter on "rateLimit": key `<ip>|<path>`, lastRequest = the last allowed
 * request, the window starting over once now - lastRequest >= window, and rows older than the
 * longest window (60 s) pruned when a window starts over.
 */
class PerIpLimiter(private val db: Db, private val ids: Ids, private val clock: Clock) {
    /** Null when allowed, else the seconds for X-Retry-After. */
    fun consume(key: String, window: Duration, max: Int): Long? = consume(key, window.toMillis(), max, 0)

    private fun consume(key: String, windowMs: Long, max: Int, depth: Int): Long? {
        check(depth < 8) { "The rate limit row kept changing." }
        val row = read(key)
        val now = clock.millis()
        if (row == null) {
            try {
                db.jdbc.sql("""insert into "rateLimit" ("id", "key", "count", "lastRequest") values (?, ?, 1, ?)""")
                    .params(ids.next(), key, now).update()
                return null
            } catch (error: DataIntegrityViolationException) {
                if (read(key) == null) throw error
                return consume(key, windowMs, max, depth + 1)
            }
        }
        if (now - row.second >= windowMs) {
            val reset = db.jdbc.sql(
                """update "rateLimit" set "count" = 1, "lastRequest" = ? where "key" = ? and "lastRequest" <= ?""",
            ).params(now, key, row.second).update()
            if (reset > 0) {
                db.jdbc.sql("""delete from "rateLimit" where "lastRequest" < ?""").param(now - LONGEST_WINDOW_MS).update()
                return null
            }
            return consume(key, windowMs, max, depth + 1)
        }
        val counted = db.jdbc.sql(
            """update "rateLimit" set "count" = "count" + 1, "lastRequest" = ? where "key" = ? and "lastRequest" > ? and "count" < ?""",
        ).params(now, key, now - windowMs, max).update()
        if (counted > 0) return null
        val fresh = read(key) ?: return consume(key, windowMs, max, depth + 1)
        if (now - fresh.second >= windowMs) return consume(key, windowMs, max, depth + 1)
        return Math.ceilDiv(fresh.second + windowMs - now, 1000L)
    }

    private fun read(key: String): Pair<Int, Long>? =
        db.jdbc.sql("""select "count", "lastRequest" from "rateLimit" where "key" = ?""").param(key)
            .query { rows, _ -> rows.getInt(1) to rows.getLong(2) }.optional().orElse(null)

    companion object {
        const val LONGEST_WINDOW_MS = 60_000L
        const val NO_IP = "no-trusted-ip"

        /** `<ip>|<path>`, the IP as Better Auth normalizes it (IPv6 by /64). */
        fun key(ip: String?, path: String): String = "${ip?.let { ClientIp.subnet(it) } ?: NO_IP}|$path"
    }
}

/** The budgets the routes spend; a test swaps in its own with @Primary. */
data class Budgets(val signIn: Budget = Budget.SIGN_IN, val register: Budget = Budget.REGISTER, val code: Budget = Budget.CODE)

@Configuration(proxyBeanMethods = false)
class LimitsConfig {
    @Bean
    fun budgets(): Budgets = Budgets()

    @Bean
    fun slotTable(db: Db, ids: Ids): SlotTable = JdbcSlotTable(db, ids)

    @Bean
    fun windowBudget(table: SlotTable, clock: Clock): WindowBudget = WindowBudget(table, clock)

    @Bean
    fun hourlySlots(table: SlotTable, clock: Clock): HourlySlots = HourlySlots(table, clock)

    @Bean
    fun perIpLimiter(db: Db, ids: Ids, clock: Clock): PerIpLimiter = PerIpLimiter(db, ids, clock)
}
