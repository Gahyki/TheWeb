package com.gahyki.theweb.auth

import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.config.Logs
import com.gahyki.theweb.db.Db
import com.gahyki.theweb.db.Ids
import com.gahyki.theweb.db.toTimestamp
import com.gahyki.theweb.events.AuthEvent
import com.gahyki.theweb.events.AuthEventSink
import com.gahyki.theweb.events.EventKind
import com.gahyki.theweb.http.ClientIp
import com.gahyki.theweb.json.JsDate
import com.gahyki.theweb.json.JsonWriter
import com.gahyki.theweb.limits.HourlySlots
import com.gahyki.theweb.limits.WindowBudget
import com.gahyki.theweb.mail.Alerts
import java.time.Duration
import java.util.concurrent.atomic.AtomicLong

/**
 * The sign-in log in "authEvent", as the TypeScript backend wrote it: an own row per event the
 * route marks OWN, and counted rows per client, path, status, code, account and clock hour for
 * the rest, at most 50 new ones an hour before clients share one. It also sends the owner's
 * alerts: each correct code, and the first wrong code of each clock hour.
 */
class SignInLog(
    private val db: Db,
    private val ids: Ids,
    private val slots: HourlySlots,
    private val alerts: Alerts,
) : AuthEventSink {
    private val prunedHour = AtomicLong(Long.MIN_VALUE)

    override fun record(event: AuthEvent) {
        try {
            write(event)
        } catch (error: Exception) {
            Logs.failure(WRITE_FAILED, error)
        }
    }

    private fun write(event: AuthEvent) {
        val hour = Math.floorDiv(event.at.toEpochMilli(), WindowBudget.HOUR)
        val row = Row(event.ip?.take(64), event.userAgent?.take(AuthEvent.USER_AGENT_MAX), event)
        val written = try {
            if (event.kind == EventKind.OWN) insert(row, null) else count(row, hour)
            true
        } catch (error: Exception) {
            Logs.failure(WRITE_FAILED, error)
            false
        }
        val claim = if (event.code in WRONG_CODE && !isInviteRole(event.account)) claimWrongCodeSlot() else Claim.None
        alertFor(row, claim != Claim.None)?.let { (subject, text) ->
            alerts.send(subject, text) { if (claim is Claim.Taken) giveBackWrongCodeSlot(claim.slot) }
        }
        if (written && prunedHour.getAndSet(hour) != hour) {
            try {
                db.jdbc.sql("""delete from "authEvent" where "createdAt" < ?""").param(event.at.minus(RETENTION).toTimestamp()).update()
            } catch (error: Exception) {
                Logs.failure("Sign-in log prune failed.", error)
            }
        }
    }

    private class Row(val ip: String?, val userAgent: String?, val event: AuthEvent)

    /** Whether this answer sends the hour's wrong-code email. */
    private sealed interface Claim {
        data object None : Claim

        data class Taken(val slot: HourlySlots.Slot) : Claim

        /** The slot couldn't be read: an extra email beats none. */
        data object Unread : Claim
    }

    private fun insert(row: Row, bucket: String?) {
        val event = row.event
        db.jdbc.sql(
            """insert into "authEvent" ("id", "createdAt", "ipAddress", "userAgent", "path", "status", "code", "bucket", "count", "account")
               values (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)""",
        ).params(listOf(ids.next(), event.at.toTimestamp(), row.ip, row.userAgent, event.path, event.status, event.code, bucket, event.account?.wire))
            .update()
    }

    private fun addOne(bucket: String): Boolean =
        db.jdbc.sql("""update "authEvent" set "count" = "count" + 1 where "bucket" = ?""").param(bucket).update() > 0

    /** The client's own counted row, a new one while the hour has room, else the shared one. */
    private fun count(row: Row, hour: Long) {
        val event = row.event
        val answer = listOf(event.path, event.status, event.code ?: "", event.account?.wire ?: "", hour).joinToString("|")
        // Better Auth limits an IPv6 client by its /64, so it is counted the same way.
        val own = "${row.ip?.let { ClientIp.subnet(it) } ?: ""}|$answer"
        if (addOne(own)) return
        if (slots.take(COUNTED_ROWS, COUNTED_ROWS_PER_HOUR) != null) {
            createCounted(row, own)
            return
        }
        val shared = "*|$answer"
        if (!addOne(shared)) createCounted(Row(null, null, event), shared)
    }

    /** Creates the bucket's row, or counts against it when another instance made it first. */
    private fun createCounted(row: Row, bucket: String) {
        try {
            insert(row, bucket)
        } catch (error: RuntimeException) {
            if (!addOne(bucket)) throw error
        }
    }

    private fun claimWrongCodeSlot(): Claim = try {
        slots.take(WRONG_CODE_SLOT, 1)?.let { Claim.Taken(it) } ?: Claim.None
    } catch (error: Exception) {
        Logs.failure(CLAIM_FAILED, error)
        Claim.Unread
    }

    /** After a failed email, so the hour's next wrong code tries again. */
    private fun giveBackWrongCodeSlot(slot: HourlySlots.Slot) {
        try {
            slots.giveBack(slot)
        } catch (error: Exception) {
            Logs.failure(CLAIM_FAILED, error)
        }
    }

    /** The fixed sentences come first; what a client sent goes last, on its own lines. */
    private fun alertFor(row: Row, firstWrongCode: Boolean): Pair<String, String>? {
        val event = row.event
        val at = JsDate.format(event.at)
        val client = "\n\nIP: ${row.ip ?: "unknown"}\nUser agent (sent by the client): ${row.userAgent?.let(JsonWriter::write) ?: "none"}"
        if (event.path in CODE_PATHS && event.status == 200 && !isInviteRole(event.account)) {
            val kind = if (event.path.endsWith("backup-code")) "backup code" else "TOTP code"
            return "Owner sign-in" to "A correct $kind was accepted at $at. $RECOVERY$client"
        }
        if (firstWrongCode) {
            return "Wrong sign-in code" to
                "A wrong or locked-out code was sent at $at. It only gets that far after a correct password." +
                " Later ones this hour send no email; the sign-in log has them. $RECOVERY$client"
        }
        return null
    }

    private fun isInviteRole(role: Role?) = role == Role.MEMBER || role == Role.PREMIUM

    companion object {
        const val WRITE_FAILED = "Sign-in log write failed."
        const val CLAIM_FAILED = "Sign-in alert claim failed."
        const val COUNTED_ROWS_PER_HOUR = 50
        private const val COUNTED_ROWS = "sign-in-log|counted-rows"
        private const val WRONG_CODE_SLOT = "sign-in-log|wrong-code"
        val RETENTION: Duration = Duration.ofDays(90)
        private const val RECOVERY = "If that wasn't you, follow Recovery in docs/owner-sign-in.md."
        val CODE_PATHS = setOf(SignInPaths.VERIFY_TOTP, SignInPaths.VERIFY_BACKUP_CODE)

        /** Codes that mail the owner: wrong ones, the one that ends a pending sign-in, and locked-out ones. */
        val WRONG_CODE = setOf("INVALID_CODE", "INVALID_BACKUP_CODE", "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE", "ACCOUNT_TEMPORARILY_LOCKED")
    }
}
