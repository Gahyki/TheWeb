package com.gahyki.theweb.auth

import com.gahyki.theweb.db.Db
import com.gahyki.theweb.db.Ids
import com.gahyki.theweb.db.toTimestamp
import com.gahyki.theweb.json.obj
import java.sql.ResultSet
import java.sql.Timestamp
import java.time.Instant

/** A "user" row, as Better Auth writes it. */
data class UserRow(
    val id: String,
    val name: String,
    val email: String,
    val emailVerified: Boolean,
    val image: String?,
    val createdAt: Instant,
    val updatedAt: Instant,
    val twoFactorEnabled: Boolean?,
    val role: String?,
) {
    /** Better Auth's user output, in its key order. */
    fun json(): Map<String, Any?> = obj(
        "name" to name,
        "email" to email,
        "emailVerified" to emailVerified,
        "image" to image,
        "createdAt" to createdAt,
        "updatedAt" to updatedAt,
        "twoFactorEnabled" to twoFactorEnabled,
        "role" to role,
        "id" to id,
    )
}

/** A user with its credential account: `password` is null when there is no such account or it has no password. */
data class CredentialUser(val user: UserRow, val password: String?)

data class TwoFactorRow(
    val id: String,
    val secret: String,
    val backupCodes: String,
    val verified: Boolean?,
    val lockedUntil: Instant?,
)

data class SessionRow(
    val id: String,
    val expiresAt: Instant,
    val createdAt: Instant,
    val updatedAt: Instant,
    val ipAddress: String?,
    val userAgent: String?,
    val userId: String,
    val twoFactorVerified: Boolean,
) {
    /** Better Auth's session output without the token, in its key order. */
    fun json(): Map<String, Any?> = obj(
        "expiresAt" to expiresAt,
        "createdAt" to createdAt,
        "updatedAt" to updatedAt,
        "ipAddress" to ipAddress,
        "userAgent" to userAgent,
        "userId" to userId,
        "twoFactorVerified" to twoFactorVerified,
        "id" to id,
    )
}

/** The user, twoFactor and session SQL the sign-in routes use, in Better Auth's formats. */
class AuthRows(private val db: Db, private val ids: Ids) {
    fun credentialUser(email: String): CredentialUser? = db.jdbc.sql(
        """select $USER_COLUMNS,
                  (select a."password" from "account" a
                   where a."userId" = u."id" and a."providerId" = 'credential' and a."accountId" = u."id"
                   order by a."createdAt" limit 1)
           from "user" u where u."email" = ?""",
    ).param(email).query { rows, _ -> CredentialUser(user(rows), rows.getString(10)) }.optional().orElse(null)

    fun user(id: String): UserRow? =
        db.jdbc.sql("""select $USER_COLUMNS from "user" u where u."id" = ?""").param(id).query { rows, _ -> user(rows) }.optional().orElse(null)

    /** The account's twoFactor row; like Better Auth, the first one when there are several. */
    fun twoFactor(userId: String): TwoFactorRow? = db.jdbc.sql(
        """select "id", "secret", "backupCodes", "verified", "lockedUntil" from "twoFactor" where "userId" = ? limit 1""",
    ).param(userId).query { rows, _ ->
        TwoFactorRow(
            id = rows.getString(1),
            secret = rows.getString(2),
            backupCodes = rows.getString(3),
            verified = rows.getObject(4) as Boolean?,
            lockedUntil = rows.getObject(5, Timestamp::class.java)?.toInstant(),
        )
    }.optional().orElse(null)

    /** Lifts a lock that has ended, unless another request locked the account again since. */
    fun clearEndedLock(twoFactorId: String, now: Instant) {
        db.jdbc.sql(
            """update "twoFactor" set "failedVerificationCount" = 0, "lockedUntil" = null where "id" = ? and "lockedUntil" <= ?""",
        ).params(twoFactorId, now.toTimestamp()).update()
    }

    /**
     * One code check for the account, taken before the code is looked at; the check that brings the
     * count to `max` sets the lock in the same statement. It is taken only while no lock is set (the
     * caller lifts an ended one first), and then always, as Better Auth reads the count only while a lock is set.
     */
    fun takeCheck(twoFactorId: String, max: Int, lockUntil: Instant): Boolean = db.jdbc.sql(
        """update "twoFactor" set "failedVerificationCount" = "failedVerificationCount" + 1,
                  "lockedUntil" = case when "failedVerificationCount" + 1 >= ? then ? else "lockedUntil" end
           where "id" = ? and "lockedUntil" is null""",
    ).params(max, lockUntil.toTimestamp(), twoFactorId).update() > 0

    /** Records a right TOTP code's step and clears the count; false when that step or a later one was already used. */
    fun acceptStep(twoFactorId: String, step: Long): Boolean = db.jdbc.sql(
        """update "twoFactor" set "lastAcceptedStep" = ?, "failedVerificationCount" = 0, "lockedUntil" = null, "verified" = true
           where "id" = ? and ("lastAcceptedStep" is null or "lastAcceptedStep" < ?)""",
    ).params(step, twoFactorId, step).update() > 0

    /** Writes the remaining backup codes and clears the count, only if no other request changed the list first. */
    fun replaceBackupCodes(twoFactorId: String, old: String, new: String): Boolean = db.jdbc.sql(
        """update "twoFactor" set "backupCodes" = ?, "failedVerificationCount" = 0, "lockedUntil" = null where "id" = ? and "backupCodes" = ?""",
    ).params(new, twoFactorId, old).update() > 0

    /** A session row; returns its token. */
    fun insertSession(userId: String, ipAddress: String, userAgent: String, twoFactorVerified: Boolean, now: Instant, lifetimeSeconds: Long): String {
        val token = ids.next()
        val at = now.toTimestamp()
        db.jdbc.sql(
            """insert into "session" ("id", "expiresAt", "token", "createdAt", "updatedAt", "ipAddress", "userAgent", "userId", "twoFactorVerified")
               values (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        ).params(ids.next(), now.plusSeconds(lifetimeSeconds).toTimestamp(), token, at, at, ipAddress, userAgent, userId, twoFactorVerified).update()
        return token
    }

    fun session(token: String): Pair<SessionRow, UserRow>? = db.jdbc.sql(
        """select $USER_COLUMNS, s."id", s."expiresAt", s."createdAt", s."updatedAt", s."ipAddress", s."userAgent", s."userId", s."twoFactorVerified"
           from "session" s join "user" u on u."id" = s."userId" where s."token" = ?""",
    ).param(token).query { rows, _ ->
        SessionRow(
            id = rows.getString(10),
            expiresAt = instant(rows, 11),
            createdAt = instant(rows, 12),
            updatedAt = instant(rows, 13),
            ipAddress = rows.getString(14),
            userAgent = rows.getString(15),
            userId = rows.getString(16),
            twoFactorVerified = rows.getBoolean(17),
        ) to user(rows)
    }.optional().orElse(null)

    fun deleteSession(token: String): Int = db.jdbc.sql("""delete from "session" where "token" = ?""").param(token).update()

    private fun user(rows: ResultSet) = UserRow(
        id = rows.getString(1),
        name = rows.getString(2),
        email = rows.getString(3),
        emailVerified = rows.getBoolean(4),
        image = rows.getString(5),
        createdAt = instant(rows, 6),
        updatedAt = instant(rows, 7),
        twoFactorEnabled = rows.getObject(8) as Boolean?,
        role = rows.getString(9),
    )

    private fun instant(rows: ResultSet, index: Int): Instant = rows.getObject(index, Timestamp::class.java).toInstant()

    private companion object {
        const val USER_COLUMNS =
            """u."id", u."name", u."email", u."emailVerified", u."image", u."createdAt", u."updatedAt", u."twoFactorEnabled", u."role""""
    }
}
