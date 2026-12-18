package com.gahyki.theweb.auth

import com.gahyki.theweb.crypto.RandomText
import com.gahyki.theweb.db.Db
import com.gahyki.theweb.db.Ids
import com.gahyki.theweb.db.toTimestamp
import java.sql.Timestamp
import java.time.Clock
import java.time.Instant
import java.util.concurrent.atomic.AtomicLong

/**
 * A password step waiting for its code, in Better Auth's verification rows: `2fa-<20>` holds the
 * user id, and `2fa-attempts-2fa-<20>` how many codes it has had, both for 600 seconds.
 */
class PendingSignIns(private val db: Db, private val ids: Ids, private val random: RandomText, private val clock: Clock) {
    data class Pending(val identifier: String, val userId: String, val expiresAt: Instant)

    sealed interface Attempt {
        /** A try is taken; `count` is how many came before it. */
        data class Taken(val count: Int) : Attempt

        /** The attempts row is gone: another code check holds it, or the sign-in ended. */
        data object NoRow : Attempt

        /** Every try is used: the pending sign-in is ended. */
        data object UsedUp : Attempt
    }

    private val nextCleanup = AtomicLong(Long.MIN_VALUE)

    /** Starts a pending sign-in for `userId`; returns its identifier, the two_factor cookie's value. */
    fun create(userId: String, now: Instant): String {
        val identifier = PREFIX + random.text(20)
        val expiresAt = now.plusSeconds(LIFETIME_SECONDS)
        db.inTransaction {
            insert(identifier, userId, expiresAt, now)
            insert(attemptsOf(identifier), "0", expiresAt, now)
        }
        return identifier
    }

    /** The pending sign-in, while it lasts. Expired rows are cleared as Better Auth clears them. */
    fun find(identifier: String, now: Instant): Pending? {
        val found = db.jdbc.sql(
            """select "value", "expiresAt" from "verification" where "identifier" = ? order by "createdAt" desc limit 1""",
        ).param(identifier).query { rows, _ -> rows.getString(1) to rows.getObject(2, Timestamp::class.java).toInstant() }.optional().orElse(null)
        cleanUp(identifier, found?.second, now)
        if (found == null || !found.second.isAfter(now)) return null
        return Pending(identifier, found.first, found.second)
    }

    /** Takes one try, out of `allowed`; with none left the pending sign-in is ended. */
    fun beginAttempt(pending: Pending, allowed: Int, now: Instant): Attempt {
        val consumed = consume(attemptsOf(pending.identifier), now) ?: return Attempt.NoRow
        val count = consumed.takeIf { DIGITS.matches(it) }?.toIntOrNull() ?: allowed
        if (count >= allowed) {
            consume(pending.identifier, now)
            return Attempt.UsedUp
        }
        return Attempt.Taken(count)
    }

    /** Writes the attempts row again with `count`, keeping the pending sign-in's end; a failure only loses the row. */
    fun rearm(pending: Pending, count: Int, now: Instant) {
        try {
            insert(attemptsOf(pending.identifier), count.toString(), pending.expiresAt, now)
        } catch (_: RuntimeException) {
            // Better Auth ignores this failure too: the pending sign-in then ends at its next code.
        }
    }

    /** Ends the pending sign-in; its user id, or null when it was gone or expired. */
    fun consume(identifier: String, now: Instant): String? = db.inTransaction {
        val latest = db.jdbc.sql(
            """select "id", "createdAt" from "verification" where "identifier" = ? order by "createdAt" desc limit 1""",
        ).param(identifier).query { rows, _ -> rows.getString(1) to rows.getObject(2, Timestamp::class.java) }.optional().orElse(null)
            ?: return@inTransaction null
        db.jdbc.sql("""delete from "verification" where "identifier" = ? and "id" <> ? and "createdAt" <= ?""")
            .params(identifier, latest.first, latest.second).update()
        val deleted = db.jdbc.sql("""delete from "verification" where "id" = ? returning "value", "expiresAt"""")
            .param(latest.first).query { rows, _ -> rows.getString(1) to rows.getObject(2, Timestamp::class.java).toInstant() }
            .optional().orElse(null)
        deleted?.takeUnless { it.second.isBefore(now) }?.first
    }

    private fun insert(identifier: String, value: String, expiresAt: Instant, now: Instant) {
        val at = now.toTimestamp()
        db.jdbc.sql(
            """insert into "verification" ("id", "identifier", "value", "expiresAt", "createdAt", "updatedAt") values (?, ?, ?, ?, ?, ?)""",
        ).params(ids.next(), identifier, value, expiresAt.toTimestamp(), at, at).update()
    }

    /** Every expired row at most once a minute per instance, else this identifier's expired rows. */
    private fun cleanUp(identifier: String, expiresAt: Instant?, now: Instant) {
        val ms = clock.millis()
        val next = nextCleanup.get()
        if (ms >= next && nextCleanup.compareAndSet(next, ms + CLEANUP_INTERVAL_MS)) {
            db.jdbc.sql("""delete from "verification" where "expiresAt" < ?""").param(now.toTimestamp()).update()
        } else if (expiresAt != null && expiresAt.isBefore(now)) {
            db.jdbc.sql("""delete from "verification" where "identifier" = ? and "expiresAt" < ?""").params(identifier, now.toTimestamp()).update()
        }
    }

    companion object {
        const val PREFIX = "2fa-"
        const val LIFETIME_SECONDS = 600L
        const val CLEANUP_INTERVAL_MS = 60_000L

        /** A pending sign-in's identifier: `2fa-` and 20 characters from Better Auth's default set. */
        val IDENTIFIER = Regex("2fa-[A-Za-z0-9_-]{20}")
        private val DIGITS = Regex("[0-9]{1,9}")

        fun attemptsOf(identifier: String) = "2fa-attempts-$identifier"
    }
}
