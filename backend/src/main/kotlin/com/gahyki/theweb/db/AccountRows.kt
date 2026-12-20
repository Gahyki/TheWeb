package com.gahyki.theweb.db

import com.gahyki.theweb.contract.Role
import java.time.Instant

/**
 * Writes accounts in Better Auth's format, so the TypeScript backend reads them after a
 * rollback: the user, its credential account and its twoFactor row. Call inside a transaction.
 */
class AccountRows(private val db: Db, private val ids: Ids) {
    data class NewUser(val id: String, val email: String)

    /** `name` is Better Auth's, which holds the role's label; the first and last name are the account's own. */
    fun insertUser(
        email: String,
        name: String,
        emailVerified: Boolean,
        twoFactorEnabled: Boolean,
        role: Role,
        now: Instant,
        firstName: String? = null,
        lastName: String? = null,
    ): NewUser {
        val id = ids.next()
        val at = now.toTimestamp()
        db.jdbc.sql(
            """insert into "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt", "twoFactorEnabled", "role", "firstName", "lastName")
               values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        ).params(listOf(id, name, email, emailVerified, at, at, twoFactorEnabled, role.wire, firstName, lastName)).update()
        return NewUser(id, email)
    }

    fun insertCredentialAccount(userId: String, passwordHash: String, now: Instant): String {
        val id = ids.next()
        val at = now.toTimestamp()
        db.jdbc.sql(
            """insert into "account" ("id", "accountId", "providerId", "userId", "password", "createdAt", "updatedAt")
               values (?, ?, 'credential', ?, ?, ?, ?)""",
        ).params(id, userId, userId, passwordHash, at, at).update()
        return id
    }

    fun insertTwoFactor(userId: String, secret: String, backupCodes: String, verified: Boolean, lastAcceptedStep: Long?): String {
        val id = ids.next()
        db.jdbc.sql(
            """insert into "twoFactor" ("id", "secret", "backupCodes", "userId", "verified", "failedVerificationCount", "lockedUntil", "lastAcceptedStep")
               values (?, ?, ?, ?, ?, 0, null, ?)""",
        ).params(listOf(id, secret, backupCodes, userId, verified, lastAcceptedStep)).update()
        return id
    }
}
