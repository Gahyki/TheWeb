package com.gahyki.theweb.registration

import com.gahyki.theweb.contract.RegistrationContract
import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.config.Logs
import com.gahyki.theweb.config.Settings
import com.gahyki.theweb.crypto.BackupCodes
import com.gahyki.theweb.crypto.PasswordHash
import com.gahyki.theweb.crypto.RandomText
import com.gahyki.theweb.crypto.SecretBox
import com.gahyki.theweb.crypto.Totp
import com.gahyki.theweb.db.AccountRows
import com.gahyki.theweb.db.Db
import com.gahyki.theweb.events.AuthEvent
import com.gahyki.theweb.events.AuthEventSink
import com.gahyki.theweb.events.EventKind
import com.gahyki.theweb.http.Call
import com.gahyki.theweb.http.ErrorFamily
import com.gahyki.theweb.http.Pipeline
import com.gahyki.theweb.http.Refusal
import com.gahyki.theweb.http.Reply
import com.gahyki.theweb.json.JsDate
import com.gahyki.theweb.json.JsonArray
import com.gahyki.theweb.json.JsonString
import com.gahyki.theweb.json.JsonWriter
import com.gahyki.theweb.json.StrictJson
import com.gahyki.theweb.json.obj
import com.gahyki.theweb.limits.Budgets
import com.gahyki.theweb.limits.PerIpLimiter
import com.gahyki.theweb.limits.WindowBudget
import com.gahyki.theweb.limits.tooManyRequests
import com.gahyki.theweb.mail.Alerts
import com.gahyki.theweb.validation.Passwords
import com.gahyki.theweb.validation.PersonName
import java.sql.SQLException
import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.util.Locale

/** The three register steps under /api/auth. */
enum class RegisterStep(val path: String) {
    CHECK(RegistrationContract.current.checkPath),
    START(RegistrationContract.current.startPath),
    FINISH(RegistrationContract.current.finishPath),
}

/** A refusal from the contract's table, by its code. */
internal class RegisterRefusal(val code: String) : RuntimeException(code)

/**
 * Registration with an invite, as the TypeScript backend did it: check the invite, start the
 * TOTP setup, then finish with the password and a code. No session is read or made; the invite
 * is the credential. Every answer goes to the sign-in log, and a registration mails the owner.
 */
class Registration(
    private val invites: InviteStore,
    private val rows: InviteRows,
    private val accounts: AccountLookup,
    private val accountRows: AccountRows,
    private val db: Db,
    private val box: SecretBox,
    private val random: RandomText,
    private val hasher: PasswordHash,
    private val windowBudget: WindowBudget,
    private val budgets: Budgets,
    private val limiter: PerIpLimiter,
    private val sink: AuthEventSink,
    private val alerts: Alerts,
    private val settings: Settings,
    private val clock: Clock,
) {
    private val contract = RegistrationContract.current

    /** A new account: its invite, and the names the client sent, stored normalized. */
    private class NewAccount(val record: InviteRecord, val firstName: String, val lastName: String)

    private class Answer(val reply: Reply, val code: String?, val registered: NewAccount? = null)

    private sealed interface Finished {
        data class Refused(val code: String) : Finished

        class Registered(val record: InviteRecord, val backupCodes: List<String>) : Finished
    }

    fun handle(step: RegisterStep, call: Call): Reply {
        val limit = try {
            limited(step, call)
        } catch (error: Exception) {
            // Express answered these before Better Auth's router, in its own family.
            val reply = Pipeline.unhandledApiError(reason(error))
            record(step, call, 500, null, null)
            return reply
        }
        val answer = try {
            limit ?: when (step) {
                RegisterStep.CHECK -> check(call)
                RegisterStep.START -> start(call)
                RegisterStep.FINISH -> finish(call)
            }
        } catch (refusal: RegisterRefusal) {
            refused(refusal.code)
        } catch (error: Exception) {
            record(step, call, 500, null, null)
            throw error
        }
        record(step, call, answer.reply.status, answer.code, answer.registered)
        return answer.reply
    }

    /** The pipeline's own refusals for these routes: a guard's 403 or VALIDATION_ERROR, both counted. */
    fun refusedEarly(step: RegisterStep, refusal: Refusal) {
        sink.record(AuthEvent(step.path, refusal.status, refusal.code, null, refusal.ip, refusal.userAgent, EventKind.COUNTED, refusal.at))
    }

    /** The register budget, shared by the three steps, then the step's own per-IP limit. */
    private fun limited(step: RegisterStep, call: Call): Answer? {
        val taken = windowBudget.take(WindowBudget.REGISTER, budgets.register)
        // Express wrote the budget's 429 and Better Auth the limit's, each in its own family.
        if (taken is WindowBudget.Result.Refused) return Answer(tooManyRequests(taken.retryAfterSeconds, ErrorFamily.API), REGISTER_BUDGET)
        val wait = limiter.consume(PerIpLimiter.key(call.ip, step.path), PER_IP_WINDOW, PER_IP_MAX) ?: return null
        return Answer(tooManyRequests(wait, ErrorFamily.AUTH), null)
    }

    private fun check(call: Call): Answer {
        val invite = open(call.schemaFields().string("token"), call.now)
        return Answer(Reply.json(200, obj("email" to invite.record.email), ErrorFamily.AUTH), null)
    }

    private fun start(call: Call): Answer {
        val token = call.schemaFields().string("token")
        open(token, call.now)
        val secret = random.text(SECRET_LENGTH)
        val setup = InviteSetup(box.encrypt(secret), box.encrypt(JsonWriter.write(BackupCodes.generate(random))))
        val started = db.inTransaction {
            val used = useUp(token) ?: return@inTransaction null
            rows.insert(token, used.record.copy(setup = setup).serialize(), used.expiresAt)
            used
        } ?: throw RegisterRefusal(INVITE_BUSY)
        return Answer(Reply.json(200, obj("totpURI" to Totp.uri(secret, started.record.email)), ErrorFamily.AUTH), null)
    }

    private fun finish(call: Call): Answer {
        val fields = call.schemaFields()
        val token = fields.string("token")
        val password = fields.string("password")
        val code = fields.string("code")
        val firstName = PersonName.normalized(fields.string("firstName"))
        val lastName = PersonName.normalized(fields.string("lastName"))
        val invite = open(token, call.now)
        if (invite.record.setup == null) throw RegisterRefusal(SETUP_NOT_STARTED)
        if (password.length < Passwords.MIN_LENGTH) throw RegisterRefusal(PASSWORD_TOO_SHORT)
        if (password.length > Passwords.MAX_LENGTH) throw RegisterRefusal(PASSWORD_TOO_LONG)
        val finished = try {
            // Refusals that keep what the step wrote are returned; a throw rolls everything back.
            db.inTransaction { register(token, password, code, firstName, lastName, call.now) }
        } catch (refusal: RegisterRefusal) {
            throw refusal
        } catch (error: Exception) {
            // Another request may have made the account first; the email is unique.
            if (runCatching { accounts.findByEmail(invite.record.email) }.getOrNull() != null) throw RegisterRefusal(INVALID_INVITE)
            Logs.failure("Registration failed.", reason(error))
            throw RegisterRefusal(REGISTRATION_FAILED)
        }
        return when (finished) {
            is Finished.Refused -> refused(finished.code)
            is Finished.Registered -> Answer(
                Reply.json(
                    200,
                    obj("email" to finished.record.email, "role" to finished.record.role.wire, "backupCodes" to finished.backupCodes),
                    ErrorFamily.AUTH,
                ),
                null,
                NewAccount(finished.record, firstName, lastName),
            )
        }
    }

    private fun register(token: String, password: String, code: String, firstName: String, lastName: String, now: Instant): Finished {
        val used = useUp(token) ?: return Finished.Refused(INVITE_BUSY)
        val record = used.record
        val setup = record.setup ?: throw RegisterRefusal(SETUP_NOT_STARTED)
        val step = Totp.verify(Totp.key(box.decrypt(setup.secret)), code, now.toEpochMilli())
        if (step == null) {
            val wrongCodes = record.wrongCodes + 1
            if (wrongCodes >= contract.inviteWrongCodes) return Finished.Refused(TOO_MANY_SETUP_CODES)
            rows.insert(token, record.copy(wrongCodes = wrongCodes).serialize(), used.expiresAt)
            return Finished.Refused(INVALID_SETUP_CODE)
        }
        val backupCodes = backupCodesOf(box.decrypt(setup.backupCodes))
        // Only after a right code, so a wrong one costs no scrypt.
        val hash = hasher.hash(password)
        val user = accountRows.insertUser(record.email.lowercase(Locale.ROOT), record.role.label, false, true, record.role, now, firstName, lastName)
        accountRows.insertCredentialAccount(user.id, hash, now)
        // The code's step counts as accepted, so the same code can't sign in afterwards.
        accountRows.insertTwoFactor(user.id, setup.secret, setup.backupCodes, true, step)
        return Finished.Registered(record, backupCodes)
    }

    /** The open invite for `token`, refused alike when it is unknown, ended, the owner's, or its email has an account. */
    private fun open(token: String, now: Instant): Invite {
        val invite = invites.read(token, now) ?: throw RegisterRefusal(INVALID_INVITE)
        val ownerEmail = settings.signIn?.ownerEmail
        if (invite.record.email.lowercase(Locale.ROOT) == ownerEmail) throw RegisterRefusal(INVALID_INVITE)
        if (accounts.findByEmail(invite.record.email) != null) throw RegisterRefusal(INVALID_INVITE)
        return invite
    }

    /** Deletes the invite's row and returns it, or null if another request used it first. */
    private fun useUp(token: String): Invite? {
        val row = rows.consume(token) ?: return null
        return InviteRecord.parse(row.value)?.let { Invite(it, row.expiresAt) }
    }

    private fun backupCodesOf(text: String): List<String> {
        val list = StrictJson.parse(text) as? JsonArray ?: throw IllegalStateException("The stored backup codes aren't a list.")
        return list.items.map { (it as? JsonString)?.value ?: throw IllegalStateException("The stored backup codes aren't a list.") }
    }

    private fun refused(code: String): Answer {
        val error = contract.error(code)
        return Answer(Reply.authError(error.status, error.message, code), code)
    }

    /** A failed log row or alert never changes the answer: the sink never throws, and an alert's failure is caught. */
    private fun record(step: RegisterStep, call: Call, status: Int, code: String?, registered: NewAccount?) {
        val at = clock.instant()
        val kind = if (status == 200 || code in OWN_ROW) EventKind.OWN else EventKind.COUNTED
        sink.record(AuthEvent(step.path, status, code, registered?.record?.role, call.ip, call.userAgent, kind, at))
        if (registered == null) return
        try {
            alerts.send(subjectFor(registered.record.role), alertText(registered, call, at))
        } catch (error: Exception) {
            Logs.failure("Sign-in alert failed.", error)
        }
    }

    private fun subjectFor(role: Role) = if (role == Role.PREMIUM) "New premium account registered" else "New member registered"

    /** The fixed sentences first; what the client sent goes last, on lines of its own. */
    private fun alertText(registered: NewAccount, call: Call, at: Instant): String =
        "A ${registered.record.role} account was registered with an invite at ${JsDate.format(at)}. If you didn't send that invite, remove the account:" +
            " see Members in docs/owner-sign-in.md.\n\nEmail (from the invite): ${registered.record.email}" +
            "\n\nName (sent by the client): ${JsonWriter.write("${registered.firstName} ${registered.lastName}")}" +
            "\nIP: ${call.ip ?: "unknown"}\nUser agent (sent by the client): ${call.userAgent?.take(AuthEvent.USER_AGENT_MAX)?.let(JsonWriter::write) ?: "none"}"

    /** The database's own error rather than Spring's wrapper, whose first line is the statement. */
    private fun reason(error: Throwable): Throwable =
        generateSequence(error) { it.cause }.firstOrNull { it is SQLException } ?: error

    companion object {
        const val INVALID_INVITE = "INVALID_INVITE"
        const val INVITE_BUSY = "INVITE_BUSY"
        const val SETUP_NOT_STARTED = "SETUP_NOT_STARTED"
        const val INVALID_SETUP_CODE = "INVALID_SETUP_CODE"
        const val TOO_MANY_SETUP_CODES = "TOO_MANY_SETUP_CODES"
        const val PASSWORD_TOO_SHORT = "PASSWORD_TOO_SHORT"
        const val PASSWORD_TOO_LONG = "PASSWORD_TOO_LONG"
        const val REGISTRATION_FAILED = "REGISTRATION_FAILED"
        const val REGISTER_BUDGET = "REGISTER_BUDGET"

        /** Answers past a valid invite get a row of their own in the sign-in log; the rest are counted. */
        val OWN_ROW: Set<String> = setOf(
            INVALID_SETUP_CODE, TOO_MANY_SETUP_CODES, SETUP_NOT_STARTED, INVITE_BUSY, PASSWORD_TOO_SHORT, PASSWORD_TOO_LONG, REGISTRATION_FAILED,
        )

        val PER_IP_WINDOW: Duration = Duration.ofSeconds(60)
        const val PER_IP_MAX = 5
        const val SECRET_LENGTH = 32
    }
}
