package com.gahyki.theweb.auth

import com.gahyki.theweb.account.Account
import com.gahyki.theweb.account.AccountCheck
import com.gahyki.theweb.account.AccountResult
import com.gahyki.theweb.account.OwnAccountRows
import com.gahyki.theweb.config.Logs
import com.gahyki.theweb.contract.RegistrationContract
import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.http.BodyKind
import com.gahyki.theweb.http.Call
import com.gahyki.theweb.http.ErrorFamily
import com.gahyki.theweb.http.Guard
import com.gahyki.theweb.http.Reply
import com.gahyki.theweb.http.RouteSpec
import com.gahyki.theweb.json.obj
import com.gahyki.theweb.validation.ObjectSchema
import com.gahyki.theweb.validation.PersonName
import com.gahyki.theweb.validation.personName

/**
 * The signed-in account's own routes under /api/auth: its name, and deleting itself. Each acts on
 * the account and session the account check found, never on an id the body names; the body may
 * carry no other key.
 */
class AccountRoutes(
    private val kit: SignInKit,
    private val accounts: AccountCheck,
    private val own: OwnAccountRows,
    contract: RegistrationContract,
) {
    private val namePath = contract.accountNamePath
    private val deletePath = contract.accountDeletePath

    private val deleteBody: ObjectSchema = run {
        // Shown in the refusal as a zod pattern, so the word is kept to letters.
        require(WORD.matches(contract.deleteConfirm)) { "The delete confirmation must be lowercase letters." }
        ObjectSchema.of { string("confirm", pattern = Regex(contract.deleteConfirm)) }
    }

    fun name() = RouteSpec(
        "POST",
        SignInPaths.BASE + namePath,
        ErrorFamily.AUTH,
        BodyKind.Schema(NAME_BODY),
        needsSignIn = true,
        guard = Guard.SIGN_IN,
        handler = ::saveName,
    )

    fun delete() = RouteSpec(
        "POST",
        SignInPaths.BASE + deletePath,
        ErrorFamily.AUTH,
        BodyKind.Schema(deleteBody),
        needsSignIn = true,
        guard = Guard.SIGN_IN,
        onRefused = { refusal -> kit.refused(deletePath, refusal, null) },
        handler = ::deleteSelf,
    )

    /** Not in the sign-in log, as sign-out isn't. */
    private fun saveName(call: Call): Reply {
        val account = when (val checked = accounts.check(call)) {
            is AccountResult.Refused -> return checked.reply()
            is AccountResult.Allowed -> checked.account
        }
        val fields = call.schemaFields()
        val firstName = PersonName.normalized(fields.string("firstName"))
        val lastName = PersonName.normalized(fields.string("lastName"))
        try {
            kit.limited(call, namePath, WINDOW, MAX)?.let { return it }
            if (!own.setNames(account.id, account.sessionId, firstName, lastName, call.now)) return AccountResult.Refused.SIGNED_OUT.reply()
        } catch (error: Exception) {
            // The id alone: the names and the email stay out of the logs.
            Logs.failure("Saving the name failed. ${account.id}", error)
            return Reply.authError(503, "Saving failed. Try again.", SAVE_FAILED)
        }
        return Reply.json(200, obj("firstName" to firstName, "lastName" to lastName), ErrorFamily.AUTH)
    }

    private fun deleteSelf(call: Call): Reply {
        // Without a validly signed session cookie there is nothing to look up, so the database stays asleep and nothing is logged.
        if (call.signedCookie(kit.cookies.sessionToken) == null) return AccountResult.Refused.SIGNED_OUT.reply()
        return kit.logged(deletePath, call) { track ->
            when (val checked = accounts.check(call)) {
                is AccountResult.Refused -> Outcome(checked.reply(), checked.code)
                is AccountResult.Allowed -> {
                    track.account = checked.account.role
                    deleteChecked(call, checked.account, track)
                }
            }
        }
    }

    private fun deleteChecked(call: Call, account: Account, track: Track): Outcome {
        val removed = try {
            kit.limited(call, deletePath, WINDOW, MAX)?.let { return Outcome(it, null) }
            if (account.role == Role.OWNER) return Outcome(Reply.authError(403, OWNER_MESSAGE, OWNER_CANNOT_DELETE), OWNER_CANNOT_DELETE)
            own.delete(account.id, account.sessionId)
        } catch (error: Exception) {
            Logs.failure("Deleting the account failed. ${account.id}", error)
            return Outcome(Reply.authError(503, "Deleting the account failed. Try again.", DELETE_FAILED), DELETE_FAILED)
        }
        // The session or the account ended meanwhile, or the account isn't a member's any more.
        if (removed == null) return Outcome(AccountResult.Refused.SIGNED_OUT.reply(), AccountResult.Refused.SIGNED_OUT.code)
        val role = removed.role ?: account.role
        track.account = role
        // The id and the role alone: the email and the names stay out of the logs.
        Logs.warn("Account deleted in Settings. ${account.id} ($role)")
        val cookies = kit.cookies
        val cleared = listOf(cookies.expire(cookies.sessionToken), cookies.expire(cookies.sessionData), cookies.expire(cookies.dontRemember))
        return Outcome(Reply.json(200, obj("success" to true), ErrorFamily.AUTH).withCookies(cleared), null)
    }

    companion object {
        const val SAVE_FAILED = "SAVE_FAILED"
        const val DELETE_FAILED = "DELETE_FAILED"
        const val OWNER_CANNOT_DELETE = "OWNER_CANNOT_DELETE"
        const val OWNER_MESSAGE = "The owner account can't be deleted here."

        /** Sign-out's limit: neither route does much work, so the limit is only against floods. */
        val WINDOW = SignInRoutes.SESSION_WINDOW
        const val MAX = SignInRoutes.SESSION_MAX

        private val WORD = Regex("[a-z]+")

        val NAME_BODY: ObjectSchema = ObjectSchema.of {
            personName("firstName")
            personName("lastName")
        }
    }
}
