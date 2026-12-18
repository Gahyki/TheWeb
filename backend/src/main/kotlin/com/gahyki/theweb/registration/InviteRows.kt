package com.gahyki.theweb.registration

import com.gahyki.theweb.db.Db
import com.gahyki.theweb.db.Ids
import com.gahyki.theweb.db.toTimestamp
import java.sql.ResultSet
import java.time.Clock
import java.time.Instant
import java.util.concurrent.atomic.AtomicLong

/**
 * Invite rows in Better Auth's "verification" table, read and written the way its internal
 * adapter does: the hashed identifier first, then the plain one; the newest row by createdAt;
 * a consume that deletes the row in a transaction; and expired rows pruned at most once a
 * minute. Open, so a test can stand between a step's reads and writes.
 */
open class InviteRows(private val db: Db, private val ids: Ids, private val clock: Clock) {
    class Row(val id: String, val identifier: String, val value: String, val expiresAt: Instant, val createdAt: Instant) {
        override fun toString(): String = "Row($id)"
    }

    private val nextCleanup = AtomicLong(0)

    /** The newest row for `token`, or null. Prunes expired rows as findVerificationValue does. */
    open fun find(token: String): Row? {
        val found = identifiers(token).firstNotNullOfOrNull(::latest)
        val now = clock.instant()
        val due = nextCleanup.get()
        if (now.toEpochMilli() >= due && nextCleanup.compareAndSet(due, now.toEpochMilli() + CLEANUP_INTERVAL_MS)) {
            db.jdbc.sql("""delete from "verification" where "expiresAt" < ?""").param(now.toTimestamp()).update()
        } else if (found != null && found.expiresAt < now) {
            db.jdbc.sql("""delete from "verification" where "identifier" = ? and "expiresAt" < ?""")
                .params(found.identifier, now.toTimestamp()).update()
        }
        return found
    }

    /**
     * Deletes the newest row for `token` and returns it, or null when there is none, another
     * request deleted it first, or it had expired (it is deleted all the same). Older rows for the
     * same identifier go with it. Joins the caller's transaction.
     */
    open fun consume(token: String): Row? = db.inTransaction {
        var consumed: Row? = null
        for (identifier in identifiers(token)) {
            val latest = latest(identifier) ?: continue
            val deleted = db.jdbc.sql("""delete from "verification" where "id" = ? returning $COLUMNS""")
                .param(latest.id).query(::row).optional().orElse(null) ?: continue
            // After the delete, so a request that lost the row never removes one the winner wrote.
            db.jdbc.sql("""delete from "verification" where "identifier" = ? and "id" <> ? and "createdAt" <= ?""")
                .params(identifier, latest.id, latest.createdAt.toTimestamp()).update()
            consumed = deleted
            break
        }
        consumed?.takeIf { it.expiresAt >= clock.instant() }
    }

    /** Stores an invite under its hashed identifier. */
    open fun insert(token: String, value: String, expiresAt: Instant) {
        val now = clock.instant().toTimestamp()
        db.jdbc.sql(
            """insert into "verification" ("id", "identifier", "value", "expiresAt", "createdAt", "updatedAt") values (?, ?, ?, ?, ?, ?)""",
        ).params(ids.next(), InviteRecord.hashedIdentifier(token), value, expiresAt.toTimestamp(), now, now).update()
    }

    /** Every row whose value starts like an invite's, with no cap on how many. */
    open fun inviteRows(): List<Row> =
        db.jdbc.sql("""select $COLUMNS from "verification" where starts_with("value", ?) order by "createdAt", "id"""")
            .param(InviteRecord.VALUE_PREFIX).query(::row).list()

    open fun delete(id: String): Int = db.jdbc.sql("""delete from "verification" where "id" = ?""").param(id).update()

    private fun identifiers(token: String) = listOf(InviteRecord.hashedIdentifier(token), InviteRecord.plainIdentifier(token))

    private fun latest(identifier: String): Row? =
        db.jdbc.sql("""select $COLUMNS from "verification" where "identifier" = ? order by "createdAt" desc limit 1""")
            .param(identifier).query(::row).optional().orElse(null)

    @Suppress("UNUSED_PARAMETER")
    private fun row(rows: ResultSet, index: Int): Row =
        Row(rows.getString(1), rows.getString(2), rows.getString(3), rows.getTimestamp(4).toInstant(), rows.getTimestamp(5).toInstant())

    companion object {
        const val CLEANUP_INTERVAL_MS = 60_000L
        private const val COLUMNS = """"id", "identifier", "value", "expiresAt", "createdAt""""
    }
}
