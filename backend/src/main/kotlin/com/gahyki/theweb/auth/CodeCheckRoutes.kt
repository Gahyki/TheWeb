package com.gahyki.theweb.auth

import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.config.Logs
import com.gahyki.theweb.crypto.SecretBox
import com.gahyki.theweb.crypto.Totp
import com.gahyki.theweb.crypto.Unreadable
import com.gahyki.theweb.http.AuthCookies
import com.gahyki.theweb.http.BodyKind
import com.gahyki.theweb.http.Call
import com.gahyki.theweb.http.ErrorFamily
import com.gahyki.theweb.http.Guard
import com.gahyki.theweb.http.Reply
import com.gahyki.theweb.http.RouteSpec
import com.gahyki.theweb.json.JsonArray
import com.gahyki.theweb.json.JsonRefused
import com.gahyki.theweb.json.JsonString
import com.gahyki.theweb.json.JsonWriter
import com.gahyki.theweb.json.StrictJson
import com.gahyki.theweb.json.obj
import com.gahyki.theweb.limits.WindowBudget
import com.gahyki.theweb.limits.tooManyRequests
import com.gahyki.theweb.validation.ConstantTime
import com.gahyki.theweb.validation.ObjectSchema
import com.gahyki.theweb.validation.Patterns
import java.time.Duration

/** How a sent backup code is compared with each stored one. */
fun interface CodeCompare {
    fun same(stored: String, sent: String): Boolean
}

/**
 * POST /api/auth/two-factor/verify-totp and verify-backup-code: the second step of a sign-in,
 * for the pending sign-in a validly signed two_factor cookie names. A session cookie is ignored.
 */
class CodeCheckRoutes(
    private val kit: SignInKit,
    private val rows: AuthRows,
    private val pending: PendingSignIns,
    private val box: SecretBox,
    private val compare: CodeCompare,
) {
    enum class Kind(val path: String, val pattern: Regex) {
        TOTP(SignInPaths.VERIFY_TOTP, Patterns.TOTP_CODE),
        BACKUP_CODE(SignInPaths.VERIFY_BACKUP_CODE, Patterns.BACKUP_CODE),
    }

    fun verifyTotp() = route(Kind.TOTP)

    fun verifyBackupCode() = route(Kind.BACKUP_CODE)

    private fun route(kind: Kind) = RouteSpec(
        "POST",
        SignInPaths.BASE + kind.path,
        ErrorFamily.AUTH,
        BodyKind.Schema(ObjectSchema.of { string("code", pattern = kind.pattern) }),
        needsSignIn = true,
        guard = Guard.SIGN_IN,
        onRefused = { refusal -> kit.refused(kind.path, refusal, null) },
        handler = { call -> check(call, kind) },
    )

    private fun check(call: Call, kind: Kind): Reply {
        // A request without a validly signed two_factor cookie never reaches the database, so it isn't logged either.
        val identifier = call.signedCookie(kit.cookies.twoFactor)?.takeIf { PendingSignIns.IDENTIFIER.matches(it) }
            ?: return Reply.json(401, INVALID_COOKIE, kit.familyOf(call, kit.cookies.sessionToken, kit.cookies.twoFactor))
        return kit.logged(kind.path, call) { track -> check(call, kind, identifier, track) }
    }

    private sealed interface Secret {
        data class TotpKey(val key: ByteArray) : Secret

        data class BackupCodes(val stored: String, val codes: List<String>) : Secret
    }

    private fun check(call: Call, kind: Kind, identifier: String, track: Track): Outcome {
        val now = call.now
        kit.limited(call, kind.path, CODE_WINDOW, CODE_MAX)?.let { return Outcome(it, null) }
        val signIn = pending.find(identifier, now) ?: return cookieOutcome(false)
        val user = rows.user(signIn.userId) ?: return cookieOutcome(false)
        track.account = kit.roleOf(user.role, user.email)
        val twoFactor = rows.twoFactor(user.id)
        if (user.twoFactorEnabled != true || twoFactor == null || (kind == Kind.TOTP && twoFactor.verified == false)) {
            return when (kind) {
                Kind.TOTP -> Outcome(Reply.authError(400, "TOTP not enabled", "TOTP_NOT_ENABLED"), "TOTP_NOT_ENABLED")
                Kind.BACKUP_CODE ->
                    Outcome(Reply.authError(400, "Backup codes aren't enabled", "BACKUP_CODES_NOT_ENABLED"), "BACKUP_CODES_NOT_ENABLED")
            }
        }
        val lockedUntil = twoFactor.lockedUntil
        if (lockedUntil != null) {
            if (lockedUntil.isAfter(now)) return locked()
            rows.clearEndedLock(twoFactor.id, now)
        }
        // Read before anything is counted: a secret this BETTER_AUTH_SECRET can't open costs no try, slot or budget.
        val secret = try {
            when (kind) {
                Kind.TOTP -> Secret.TotpKey(Totp.key(box.decrypt(twoFactor.secret)))
                Kind.BACKUP_CODE -> Secret.BackupCodes(twoFactor.backupCodes, parseCodes(box.decrypt(twoFactor.backupCodes)))
            }
        } catch (_: Unreadable) {
            // As the TypeScript backend's, the line names the TOTP secret only when that is unreadable too.
            Logs.error(if (kind == Kind.BACKUP_CODE && readable(twoFactor.secret)) UNREADABLE_BACKUP_CODES else unreadableLine(user.role))
            return Outcome(Reply.empty(500), null)
        }
        val count = when (val attempt = pending.beginAttempt(signIn, ALLOWED_ATTEMPTS, now)) {
            PendingSignIns.Attempt.NoRow -> return cookieOutcome(false)
            PendingSignIns.Attempt.UsedUp -> return Outcome(
                Reply.authError(400, "Too many attempts. Please request a new code.", "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE")
                    .withCookies(listOf(kit.cookies.expire(kit.cookies.twoFactor))),
                "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE",
            )
            is PendingSignIns.Attempt.Taken -> attempt.count
        }
        val budget = when (val taken = kit.windowBudget.take(WindowBudget.CODE, kit.budgets.code)) {
            is WindowBudget.Result.Refused -> {
                pending.rearm(signIn, count, now)
                return Outcome(tooManyRequests(taken.retryAfterSeconds, ErrorFamily.AUTH), "CODE_BUDGET")
            }
            is WindowBudget.Result.Taken -> taken
        }
        if (!rows.takeCheck(twoFactor.id, MAX_FAILED_CHECKS, now.plus(LOCK))) {
            pending.rearm(signIn, count, now)
            kit.windowBudget.giveBack(budget)
            return locked()
        }
        val code = call.schemaFields().string("code")
        val right = when (secret) {
            is Secret.TotpKey -> {
                val step = Totp.verify(secret.key, code, now.toEpochMilli())
                // The step must be after the last one accepted, so each code works once.
                step != null && rows.acceptStep(twoFactor.id, step)
            }
            is Secret.BackupCodes -> {
                if (ConstantTime.contains(secret.codes, code, compare::same)) {
                    val rest = box.encrypt(JsonWriter.write(secret.codes.filter { it != code }))
                    if (!rows.replaceBackupCodes(twoFactor.id, secret.stored, rest)) {
                        return Outcome(Reply.authError(409, "Failed to verify backup code. Please try again.", null), null)
                    }
                    true
                } else {
                    false
                }
            }
        }
        if (!right) {
            pending.rearm(signIn, count + 1, now)
            return when (kind) {
                Kind.TOTP -> Outcome(Reply.authError(401, "Invalid code", "INVALID_CODE"), "INVALID_CODE")
                Kind.BACKUP_CODE -> Outcome(Reply.authError(401, "Invalid backup code", "INVALID_BACKUP_CODE"), "INVALID_BACKUP_CODE")
            }
        }
        kit.windowBudget.giveBack(budget)
        val consumed = pending.consume(identifier, now)
        if (consumed == null || consumed != user.id) return cookieOutcome(true)
        val token = rows.insertSession(user.id, kit.sessionIp(call), kit.sessionUserAgent(call), true, now, AuthCookies.SESSION_MAX_AGE.toLong())
        val cookies = kit.cookies
        val reply = Reply.json(200, obj("user" to user.json()), ErrorFamily.AUTH).withCookies(
            listOf(cookies.set(cookies.sessionToken, kit.signer.sign(token), AuthCookies.SESSION_MAX_AGE), cookies.expire(cookies.twoFactor)),
        )
        return Outcome(reply, null)
    }

    private fun readable(stored: String): Boolean = try {
        box.decrypt(stored)
        true
    } catch (_: Unreadable) {
        false
    }

    private fun parseCodes(text: String): List<String> = try {
        (StrictJson.parse(text) as? JsonArray)?.items?.mapNotNull { (it as? JsonString)?.value } ?: emptyList()
    } catch (_: JsonRefused) {
        emptyList()
    }

    private fun locked() = Outcome(
        Reply.authError(
            429,
            "Too many failed verification attempts. Your account is temporarily locked. Please try again later.",
            "ACCOUNT_TEMPORARILY_LOCKED",
        ),
        "ACCOUNT_TEMPORARILY_LOCKED",
    )

    private fun cookieOutcome(expire: Boolean): Outcome {
        val reply = Reply.json(401, INVALID_COOKIE, ErrorFamily.AUTH)
        return Outcome(if (expire) reply.withCookies(listOf(kit.cookies.expire(kit.cookies.twoFactor))) else reply, "INVALID_TWO_FACTOR_COOKIE")
    }

    companion object {
        val CODE_WINDOW: Duration = Duration.ofSeconds(10)
        const val CODE_MAX = 3
        const val ALLOWED_ATTEMPTS = 5
        const val MAX_FAILED_CHECKS = 10
        val LOCK: Duration = Duration.ofSeconds(900)

        const val UNREADABLE_OWNER =
            "Sign-in: BETTER_AUTH_SECRET can't read the owner's TOTP secret; it isn't the secret used at setup. See Recovery in docs/owner-sign-in.md."
        const val UNREADABLE_MEMBER =
            "Sign-in: BETTER_AUTH_SECRET can't read this member's TOTP secret; it isn't the secret used when they registered." +
                " See Members in docs/owner-sign-in.md."
        const val UNREADABLE_PREMIUM =
            "Sign-in: BETTER_AUTH_SECRET can't read this premium account's TOTP secret; it isn't the secret used when they registered." +
                " See Members in docs/owner-sign-in.md."
        const val UNREADABLE_BACKUP_CODES = "Sign-in: BETTER_AUTH_SECRET can read this account's TOTP secret but not its backup codes."

        private val INVALID_COOKIE = obj("message" to "Invalid two factor cookie", "code" to "INVALID_TWO_FACTOR_COOKIE")

        /** By the stored role, not AUTH_OWNER_EMAIL, so a wrong one there doesn't change the line. */
        fun unreadableLine(role: String?): String = when (Role.parse(role)) {
            Role.OWNER -> UNREADABLE_OWNER
            Role.PREMIUM -> UNREADABLE_PREMIUM
            else -> UNREADABLE_MEMBER
        }
    }
}
