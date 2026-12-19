package com.gahyki.theweb.cli

import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.crypto.RandomText
import com.gahyki.theweb.db.AccountRows
import com.gahyki.theweb.db.Db
import com.gahyki.theweb.db.Ids
import com.gahyki.theweb.db.toTimestamp
import com.gahyki.theweb.invites.OwnerError
import com.gahyki.theweb.json.JsonWriter
import org.springframework.dao.DuplicateKeyException
import java.sql.ResultSet
import java.text.Normalizer
import java.time.Instant
import java.util.Locale

data class UserRow(val id: String, val name: String, val email: String, val role: String?, val twoFactorEnabled: Boolean?) {
    val isOwner: Boolean get() = role == Role.OWNER.wire
}

data class TwoFactorRow(val id: String, val secret: String, val lastAcceptedStep: Long?)

/** What the database knows about the owner's past sign-ins, as owner:reset prints it. */
data class SignInRecord(val sessions: List<Map<String, Any?>>, val twoFactor: Map<String, Any?>?) {
    fun toJson(): String = PrettyJson.write(linkedMapOf("sessions" to sessions, "twoFactor" to twoFactor))
}

/** The owner scripts' SQL, in Better Auth's formats, so the TypeScript backend reads what they write. */
open class OwnerStore(private val db: Db, random: RandomText = RandomText()) {
    private val rows = AccountRows(db, Ids(random))

    private fun user(rs: ResultSet) = UserRow(
        rs.getString("id"),
        rs.getString("name"),
        rs.getString("email"),
        rs.getString("role"),
        rs.getObject("twoFactorEnabled") as Boolean?,
    )

    /** Better Auth's findUserByEmail: the lowercased email, then the same under NFC as well. */
    open fun findUserByEmail(email: String): UserRow? {
        val found = db.jdbc.sql("""select "id", "name", "email", "role", "twoFactorEnabled" from "user" where "email" = ?""")
            .param(email.lowercase(Locale.ROOT))
            .query { rs, _ -> user(rs) }
            .list()
            .firstOrNull() ?: return null
        return found.takeIf { nfcLower(it.email) == nfcLower(email) }
    }

    private fun nfcLower(text: String) = Normalizer.normalize(text, Normalizer.Form.NFC).lowercase(Locale.ROOT)

    /** Up to `limit` accounts with the owner role. */
    fun owners(limit: Int): List<UserRow> =
        db.jdbc.sql("""select "id", "name", "email", "role", "twoFactorEnabled" from "user" where "role" = 'owner' order by "createdAt", "id" limit ?""")
            .param(limit)
            .query { rs, _ -> user(rs) }
            .list()

    /** The one owner account's email, for a script run without AUTH_OWNER_EMAIL. */
    fun ownerEmail(): String {
        val owners = owners(2)
        if (owners.isEmpty()) throw OwnerError("No account has the owner role yet. Run npm run owner:create.")
        if (owners.size > 1) throw OwnerError("More than one account has the owner role.")
        return owners[0].email
    }

    fun countRole(role: Role): Int =
        db.jdbc.sql("""select count(*) from "user" where "role" = ?""").param(role.wire).query(Int::class.java).single()

    fun credentialHash(userId: String): String? =
        db.jdbc.sql("""select "password" from "account" where "userId" = ? and "providerId" = 'credential' order by "createdAt", "id" limit 1""")
            .param(userId)
            .query { rs, _ -> rs.getString(1) }
            .list()
            .firstOrNull()

    fun twoFactor(userId: String): TwoFactorRow? =
        db.jdbc.sql("""select "id", "secret", "lastAcceptedStep" from "twoFactor" where "userId" = ? order by "id" limit 1""")
            .param(userId)
            .query { rs, _ -> TwoFactorRow(rs.getString(1), rs.getString(2), rs.getObject(3) as Long?) }
            .list()
            .firstOrNull()

    /** The owner with a password: name Owner, email verified, no TOTP yet, as owner:create made it. */
    fun createOwner(email: String, passwordHash: String, now: Instant): String = db.inTransaction { insertOwner(email, passwordHash, now) }

    /** owner:reset's delete and create, together, so a failed create leaves the old account. The new row keeps the old one's names. */
    fun replaceOwner(oldId: String, email: String, passwordHash: String, now: Instant): String = db.inTransaction {
        val names = db.jdbc.sql("""select "firstName", "lastName" from "user" where "id" = ?""")
            .param(oldId)
            .query { rs, _ -> rs.getString(1) to rs.getString(2) }
            .list()
            .firstOrNull()
        deleteUser(oldId)
        insertOwner(email, passwordHash, now, names?.first, names?.second)
    }

    private fun insertOwner(email: String, passwordHash: String, now: Instant, firstName: String? = null, lastName: String? = null): String {
        val user = try {
            rows.insertUser(
                email,
                Role.OWNER.label,
                emailVerified = true,
                twoFactorEnabled = false,
                role = Role.OWNER,
                now = now,
                firstName = firstName,
                lastName = lastName,
            )
        } catch (error: DuplicateKeyException) {
            val message = error.mostSpecificCause.message.orEmpty()
            throw OwnerError(if ("user_one_owner_idx" in message) "An account already exists for the owner." else "An account already exists for $email.")
        }
        rows.insertCredentialAccount(user.id, passwordHash, now)
        return user.id
    }

    private fun deleteUser(userId: String) {
        for (table in listOf("session", "account", "twoFactor")) {
            db.jdbc.sql("""delete from "$table" where "userId" = ?""").param(userId).update()
        }
        db.jdbc.sql("""delete from "user" where "id" = ?""").param(userId).update()
    }

    /** Better Auth's enableTwoFactor: the account's twoFactor rows give way to one not yet verified. */
    fun replaceTwoFactor(userId: String, secret: String, backupCodes: String): String = db.inTransaction {
        db.jdbc.sql("""delete from "twoFactor" where "userId" = ?""").param(userId).update()
        rows.insertTwoFactor(userId, secret, backupCodes, verified = false, lastAcceptedStep = null)
    }

    /**
     * TOTP is on once a typed code is right: the row is verified and holds that code's step, so the
     * code works only once; then every session ends. False if the row changed meanwhile.
     */
    fun finishEnrollment(twoFactorId: String, userId: String, step: Long, now: Instant): Boolean = db.inTransaction {
        val updated = db.jdbc.sql(
            """update "twoFactor" set "verified" = true, "lastAcceptedStep" = ?
               where "id" = ? and "userId" = ? and ("lastAcceptedStep" is null or "lastAcceptedStep" < ?)""",
        ).params(step, twoFactorId, userId, step).update()
        if (updated == 1) {
            db.jdbc.sql("""update "user" set "twoFactorEnabled" = true, "updatedAt" = ? where "id" = ?""").params(now.toTimestamp(), userId).update()
            db.jdbc.sql("""delete from "session" where "userId" = ?""").param(userId).update()
        }
        updated == 1
    }

    fun deleteSessions(userId: String): Int = db.jdbc.sql("""delete from "session" where "userId" = ?""").param(userId).update()

    /** The owner's sessions, newest first, and their twoFactor counters. */
    fun signInRecord(userId: String): SignInRecord {
        val sessions = db.jdbc.sql(
            """select "createdAt", "updatedAt", "ipAddress", "userAgent", "twoFactorVerified" from "session"
               where "userId" = ? order by "createdAt" desc, "id" desc""",
        ).param(userId).query { rs, _ ->
            linkedMapOf<String, Any?>(
                "createdAt" to rs.getTimestamp(1)?.toInstant(),
                "updatedAt" to rs.getTimestamp(2)?.toInstant(),
                "ipAddress" to rs.getString(3),
                "userAgent" to rs.getString(4),
                "twoFactorVerified" to rs.getObject(5) as Boolean?,
            )
        }.list()
        val twoFactor = db.jdbc.sql("""select "failedVerificationCount", "lockedUntil" from "twoFactor" where "userId" = ? order by "id" limit 1""")
            .param(userId)
            .query { rs, _ -> linkedMapOf<String, Any?>("failedVerificationCount" to rs.getInt(1), "lockedUntil" to rs.getTimestamp(2)?.toInstant()) }
            .list()
            .firstOrNull()
        return SignInRecord(sessions, twoFactor)
    }

    /** Moves a member or premium account to `role`; only those rows can change, so the owner's never does. */
    fun changeRole(userId: String, role: Role, now: Instant): Boolean =
        db.jdbc.sql("""update "user" set "role" = ?, "name" = ?, "updatedAt" = ? where "id" = ? and "role" in ('member', 'premium')""")
            .params(role.wire, role.label, now.toTimestamp(), userId)
            .update() == 1
}

/** JSON.stringify(value, null, 2). */
object PrettyJson {
    fun write(value: Any?): String = StringBuilder().also { append(it, value, "") }.toString()

    private fun append(out: StringBuilder, value: Any?, indent: String) {
        val inner = "$indent  "
        when (value) {
            is Map<*, *> -> {
                if (value.isEmpty()) {
                    out.append("{}")
                    return
                }
                out.append("{\n")
                value.entries.forEachIndexed { index, (key, item) ->
                    out.append(inner)
                    JsonWriter.string(out, key as String)
                    out.append(": ")
                    append(out, item, inner)
                    out.append(if (index < value.size - 1) ",\n" else "\n")
                }
                out.append(indent).append('}')
            }
            is List<*> -> {
                if (value.isEmpty()) {
                    out.append("[]")
                    return
                }
                out.append("[\n")
                value.forEachIndexed { index, item ->
                    out.append(inner)
                    append(out, item, inner)
                    out.append(if (index < value.size - 1) ",\n" else "\n")
                }
                out.append(indent).append(']')
            }
            else -> out.append(JsonWriter.write(value))
        }
    }
}
