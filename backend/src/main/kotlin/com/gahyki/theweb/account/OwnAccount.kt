package com.gahyki.theweb.account

import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.db.Db
import com.gahyki.theweb.db.toTimestamp
import java.time.Instant

/** An account's first and last name; each is null until the account sets it. */
data class Names(val firstName: String?, val lastName: String?)

/** What a self-deletion removed: its role alone, as nothing needs its email or names. */
data class DeletedAccount(val role: Role?)

/**
 * The signed-in account's own row, apart from AccountCheck's read: the gate shares that one, and
 * it must keep working on a database that doesn't have the name columns yet. Every write is keyed
 * to the checked session as well as the user, so a session that ended meanwhile changes nothing.
 */
open class OwnAccountRows(private val db: Db) {
    open fun names(userId: String): Names? = db.jdbc.sql("""select "firstName", "lastName" from "user" where "id" = ?""")
        .param(userId)
        .query { rows, _ -> Names(rows.getString(1), rows.getString(2)) }
        .optional()
        .orElse(null)

    /** False when the account or the session is gone. Any role, the owner's too. */
    open fun setNames(userId: String, sessionId: String, firstName: String, lastName: String, now: Instant): Boolean = db.jdbc.sql(
        """update "user" u set "firstName" = ?, "lastName" = ?, "updatedAt" = ?
           where u."id" = ? and exists (select 1 from "session" s where s."id" = ? and s."userId" = u."id")""",
    ).params(firstName, lastName, now.toTimestamp(), userId, sessionId).update() == 1

    /**
     * Deletes a member or premium account in one statement; Postgres takes its sessions, password,
     * two-factor row and what its sessions gave apps with it. The role is checked here too, so the
     * owner's row is never touched, whatever the caller checked. Null when nothing was deleted.
     */
    open fun delete(userId: String, sessionId: String): DeletedAccount? = db.jdbc.sql(
        """delete from "user" u
           where u."id" = ? and u."role" in ('member', 'premium')
             and exists (select 1 from "session" s where s."id" = ? and s."userId" = u."id")
           returning u."role"""",
    ).params(userId, sessionId).query { rows, _ -> DeletedAccount(Role.parse(rows.getString(1))) }.optional().orElse(null)
}
