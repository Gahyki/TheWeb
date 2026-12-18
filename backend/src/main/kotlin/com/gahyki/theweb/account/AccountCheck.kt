package com.gahyki.theweb.account

import com.gahyki.theweb.config.Logs
import com.gahyki.theweb.config.Settings
import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.db.Db
import com.gahyki.theweb.http.AuthCookies
import com.gahyki.theweb.http.Call
import com.gahyki.theweb.http.Reply
import java.sql.Timestamp
import java.time.Clock
import java.time.Instant

data class Account(val id: String, val email: String, val role: Role, val sessionId: String)

sealed interface AccountResult {
    data class Allowed(val account: Account) : AccountResult

    /** A refusal and how /api/me answers it. */
    enum class Refused(val status: Int, val error: String, val code: String) : AccountResult {
        NOT_CONFIGURED(503, "Sign-in is not configured.", "not_configured"),
        UNAVAILABLE(503, "Sign-in is temporarily unavailable.", "unavailable"),
        SIGNED_OUT(401, "Sign in to continue.", "signed_out"),
        NOT_ALLOWED(403, "This account is not allowed here.", "not_allowed"),
        TWO_FACTOR_REQUIRED(403, "Two-factor sign-in is required.", "two_factor_required"),
        ;

        fun reply(): Reply = Reply.apiError(status, error, "code", code)
    }
}

/** The owner's email only as the owner; every other email only as a premium account or a member. */
fun roleOf(role: String?, email: String, ownerEmail: String): Role? = when (val parsed = Role.parse(role)) {
    Role.OWNER -> if (email == ownerEmail) Role.OWNER else null
    Role.MEMBER, Role.PREMIUM -> if (email != ownerEmail) parsed else null
    null -> null
}

/**
 * The session read /api/me and the gate share: a validly signed session cookie, then the
 * session row and its user, the role against AUTH_OWNER_EMAIL, and a sign-in finished with a code.
 */
class AccountCheck(private val settings: Settings, private val db: Db, private val clock: Clock) {
    private val cookies = settings.signIn?.let { AuthCookies(it.cookiePrefix, it.secureCookies) }

    fun check(call: Call): AccountResult {
        val signIn = settings.signIn ?: return AccountResult.Refused.NOT_CONFIGURED
        // Without a validly signed cookie there is nothing to look up, so the database stays asleep.
        val token = call.signedCookie(cookies!!.sessionToken) ?: return AccountResult.Refused.SIGNED_OUT
        val row = try {
            find(token)
        } catch (error: Exception) {
            Logs.failure("Session check failed.", error)
            return AccountResult.Refused.UNAVAILABLE
        } ?: return AccountResult.Refused.SIGNED_OUT
        if (row.expiresAt.isBefore(clock.instant())) return AccountResult.Refused.SIGNED_OUT
        val role = roleOf(row.role, row.email, signIn.ownerEmail)
        if (role == null) {
            Logs.warn("Sign-in refused: account not allowed. ${row.userId}")
            return AccountResult.Refused.NOT_ALLOWED
        }
        if (row.twoFactorEnabled != true || !row.twoFactorVerified) return AccountResult.Refused.TWO_FACTOR_REQUIRED
        return AccountResult.Allowed(Account(row.userId, row.email, role, row.sessionId))
    }

    private data class Row(
        val sessionId: String,
        val expiresAt: Instant,
        val twoFactorVerified: Boolean,
        val userId: String,
        val email: String,
        val role: String?,
        val twoFactorEnabled: Boolean?,
    )

    private fun find(token: String): Row? = db.jdbc.sql(
        """select s."id", s."expiresAt", s."twoFactorVerified", u."id", u."email", u."role", u."twoFactorEnabled"
           from "session" s join "user" u on u."id" = s."userId" where s."token" = ?""",
    ).param(token).query { rows, _ ->
        Row(
            sessionId = rows.getString(1),
            expiresAt = rows.getObject(2, Timestamp::class.java).toInstant(),
            twoFactorVerified = rows.getBoolean(3),
            userId = rows.getString(4),
            email = rows.getString(5),
            role = rows.getString(6),
            twoFactorEnabled = rows.getObject(7) as Boolean?,
        )
    }.optional().orElse(null)
}
