package com.gahyki.theweb.auth

import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.account.roleOf
import com.gahyki.theweb.config.Logs
import com.gahyki.theweb.config.Settings
import com.gahyki.theweb.crypto.CookieSigner
import com.gahyki.theweb.crypto.PasswordHash
import com.gahyki.theweb.events.AuthEvent
import com.gahyki.theweb.events.AuthEventSink
import com.gahyki.theweb.events.EventKind
import com.gahyki.theweb.http.AuthCookies
import com.gahyki.theweb.http.BodyKind
import com.gahyki.theweb.http.Call
import com.gahyki.theweb.http.ClientIp
import com.gahyki.theweb.http.ErrorFamily
import com.gahyki.theweb.http.Guard
import com.gahyki.theweb.http.Pipeline
import com.gahyki.theweb.http.Refusal
import com.gahyki.theweb.http.Reply
import com.gahyki.theweb.http.RouteSpec
import com.gahyki.theweb.json.JsonObject
import com.gahyki.theweb.json.JsonString
import com.gahyki.theweb.json.obj
import com.gahyki.theweb.limits.Budgets
import com.gahyki.theweb.limits.PerIpLimiter
import com.gahyki.theweb.limits.WindowBudget
import com.gahyki.theweb.limits.tooManyRequests
import com.gahyki.theweb.validation.Email
import com.gahyki.theweb.validation.ObjectSchema
import com.gahyki.theweb.validation.Passwords
import com.gahyki.theweb.validation.jsTrim
import java.time.Duration
import java.time.Instant
import java.util.Locale

object SignInPaths {
    const val BASE = "/api/auth"
    const val SIGN_IN = "/sign-in/email"
    const val SIGN_OUT = "/sign-out"
    const val GET_SESSION = "/get-session"
    const val VERIFY_TOTP = "/two-factor/verify-totp"
    const val VERIFY_BACKUP_CODE = "/two-factor/verify-backup-code"
}

/** An answer and what the sign-in log records about it. */
class Outcome(val reply: Reply, val logCode: String?)

/**
 * A storage failure in the sign-in budget or Better Auth's per-IP limiter. Both ran before Better
 * Auth's router today, so Express answered it with its own 500 JSON.
 */
class EarlyFailure(cause: Exception) : RuntimeException(cause)

/** What a logged request has learnt so far: its account, and whether it spent the sign-in budget. */
class Track {
    var account: Role? = null
    var spentBudget = false
}

/** The parts every sign-in route shares: cookies, limits, refusals and the log. */
class SignInKit(
    val settings: Settings,
    val signer: CookieSigner,
    val sink: AuthEventSink,
    val limiter: PerIpLimiter,
    val windowBudget: WindowBudget,
    val budgets: Budgets,
) {
    val cookies: AuthCookies by lazy {
        val signIn = settings.signIn ?: error("Sign-in is off.")
        AuthCookies(signIn.cookiePrefix, signIn.secureCookies)
    }

    val ownerEmail: String get() = settings.signIn?.ownerEmail ?: error("Sign-in is off.")

    /** The session token a validly signed cookie carries; never a database call. */
    fun sessionToken(call: Call): String? = call.signedCookie(cookies.sessionToken)?.takeIf { TOKEN.matches(it) }

    /**
     * Whether the request names one of the cookies at all, read as the TypeScript backend's hasAuthCookie
     * reads it. Without one, today's Express shortcut answered, in Express's JSON type.
     */
    fun familyOf(call: Call, vararg names: String): ErrorFamily {
        val parts = call.request.getHeaders("Cookie")?.toList()?.joinToString("; ")?.split(';') ?: emptyList()
        val sent = parts.any { '=' in it && it.substringBefore('=').jsTrim() in names }
        return if (sent) ErrorFamily.AUTH else ErrorFamily.API
    }

    /** Better Auth's per-IP limiter: null when allowed, else its 429. */
    fun limited(call: Call, path: String, window: Duration, max: Int): Reply? =
        early { limiter.consume(PerIpLimiter.key(call.ip, path), window, max) }?.let { tooManyRequests(it, ErrorFamily.AUTH) }

    fun <T> early(work: () -> T): T = try {
        work()
    } catch (error: Exception) {
        throw EarlyFailure(error)
    }

    /** Express's answer to an EarlyFailure. */
    fun earlyFailed(error: EarlyFailure): Reply = Pipeline.unhandledApiError(error.cause ?: error)

    /** Better Auth's session row IP: the client's, an IPv6 one by its /64, or "" when there is none. */
    fun sessionIp(call: Call): String = call.ip?.let { ClientIp.subnet(it) } ?: ""

    fun sessionUserAgent(call: Call): String = (call.userAgent ?: "").take(AuthEvent.USER_AGENT_MAX)

    fun roleOf(role: String?, email: String): Role? = roleOf(role, email, ownerEmail)

    /** Runs a logged route: its answer is held until the row is written. An unexpected failure answers 500 with an empty body. */
    fun logged(path: String, call: Call, work: (Track) -> Outcome): Reply {
        val track = Track()
        val outcome = try {
            work(track)
        } catch (error: EarlyFailure) {
            // A counted row, whatever was spent before it.
            track.spentBudget = false
            Outcome(earlyFailed(error), null)
        } catch (error: Exception) {
            Logs.failure("Unhandled API error.", error)
            Outcome(Reply.empty(500), null)
        }
        val status = outcome.reply.status
        val kind = kindOf(path, status, outcome.logCode, track.spentBudget)
        sink.record(AuthEvent(path, status, outcome.logCode, track.account, call.ip, call.userAgent, kind, call.now))
        return outcome.reply
    }

    /** A guard or schema refusal: it spent no budget, so on sign-in it is counted too. */
    fun refused(path: String, refusal: Refusal, account: Role?) {
        val kind = kindOf(path, refusal.status, refusal.code, spentBudget = false)
        sink.record(AuthEvent(path, refusal.status, refusal.code, account, refusal.ip, refusal.userAgent, kind, refusal.at))
    }

    companion object {
        val TOKEN = Regex("[A-Za-z0-9]{32}")

        /** Codes that used up a pending sign-in's try get their own row; locked-out ones are counted. */
        private val USES_A_TRY = setOf("INVALID_CODE", "INVALID_BACKUP_CODE", "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE")

        /**
         * Sign-in answers that spent the sign-in budget get their own row, except a 429, so refusals
         * can't add rows past the counted rows' hourly cap; for code checks, each right code and each
         * that used a try.
         */
        private fun kindOf(path: String, status: Int, code: String?, spentBudget: Boolean): EventKind = when (path) {
            SignInPaths.SIGN_IN -> if (spentBudget && status != 429) EventKind.OWN else EventKind.COUNTED
            else -> if (status == 200 || code in USES_A_TRY) EventKind.OWN else EventKind.COUNTED
        }
    }
}

/** POST /api/auth/sign-in/email, POST /api/auth/sign-out and GET /api/auth/get-session. */
class SignInRoutes(
    private val kit: SignInKit,
    private val rows: AuthRows,
    private val pending: PendingSignIns,
    private val hasher: PasswordHash,
) {
    private val signInSchema = ObjectSchema.of {
        string("email")
        string("password")
    }

    fun signIn() = RouteSpec(
        "POST",
        SignInPaths.BASE + SignInPaths.SIGN_IN,
        ErrorFamily.AUTH,
        BodyKind.Schema(signInSchema),
        needsSignIn = true,
        guard = Guard.SIGN_IN,
        onRefused = { refusal -> kit.refused(SignInPaths.SIGN_IN, refusal, ownerByEmail(refusal)) },
        handler = { call -> kit.logged(SignInPaths.SIGN_IN, call) { track -> signIn(call, track) } },
    )

    fun signOut() = RouteSpec(
        "POST",
        SignInPaths.BASE + SignInPaths.SIGN_OUT,
        ErrorFamily.AUTH,
        BodyKind.Schema(ObjectSchema.EMPTY),
        needsSignIn = true,
        guard = Guard.SIGN_IN,
        handler = ::signOut,
    )

    fun getSession() = RouteSpec(
        "GET",
        SignInPaths.BASE + SignInPaths.GET_SESSION,
        ErrorFamily.AUTH,
        BodyKind.None,
        needsSignIn = true,
        guard = Guard.NONE,
        handler = ::getSession,
    )

    /** The owner, when the body's email is the owner's whatever the answer; the log's rule for sign-in. */
    private fun ownerByEmail(email: String?): Role? =
        if (email != null && email.jsTrim().lowercase(Locale.ROOT) == kit.ownerEmail) Role.OWNER else null

    private fun ownerByEmail(refusal: Refusal): Role? = ownerByEmail(((refusal.body as? JsonObject)?.get("email") as? JsonString)?.value)

    private fun signIn(call: Call, track: Track): Outcome {
        val fields = call.schemaFields()
        val email = fields.string("email")
        val password = fields.string("password")
        track.account = ownerByEmail(email)
        if (!Email.isAccountEmail(email)) return Outcome(Reply.authError(400, "Invalid email", "INVALID_EMAIL"), "INVALID_EMAIL")
        if (password.length > Passwords.MAX_LENGTH) {
            return Outcome(Reply.authError(400, "Password too long", "PASSWORD_TOO_LONG"), "PASSWORD_TOO_LONG")
        }
        when (val budget = kit.early { kit.windowBudget.take(WindowBudget.SIGN_IN, kit.budgets.signIn) }) {
            // Express answered this one today, in its own JSON type.
            is WindowBudget.Result.Refused -> return Outcome(tooManyRequests(budget.retryAfterSeconds, ErrorFamily.API), "SIGN_IN_BUDGET")
            is WindowBudget.Result.Taken -> track.spentBudget = true
        }
        kit.limited(call, SignInPaths.SIGN_IN, SIGN_IN_WINDOW, SIGN_IN_MAX)?.let { return Outcome(it, null) }
        val found = rows.credentialUser(email.lowercase(Locale.ROOT))
        val stored = found?.password
        if (stored == null) {
            hasher.verifyDummy(password)
            return wrongPassword()
        }
        if (!hasher.verify(password, stored)) return wrongPassword()
        val user = found.user
        track.account = track.account ?: kit.roleOf(user.role, user.email)
        // The answer clears the session cookie the browser sent, so the session it named ends here too.
        kit.sessionToken(call)?.let(rows::deleteSession)
        val twoFactor = rows.twoFactor(user.id)
        // A password alone never makes a session, whatever the account's twoFactorEnabled says.
        val identifier = pending.create(user.id, call.now)
        val methods = if (twoFactor != null && twoFactor.verified != false) listOf("totp") else emptyList()
        val cookies = kit.cookies
        val reply = Reply.json(200, obj("twoFactorRedirect" to true, "twoFactorMethods" to methods), ErrorFamily.AUTH).withCookies(
            listOf(
                cookies.expire(cookies.sessionToken),
                cookies.expire(cookies.sessionData),
                cookies.set(cookies.twoFactor, kit.signer.sign(identifier), AuthCookies.TWO_FACTOR_MAX_AGE),
            ),
        )
        return Outcome(reply, null)
    }

    private fun wrongPassword() =
        Outcome(Reply.authError(401, "Invalid email or password", "INVALID_EMAIL_OR_PASSWORD"), "INVALID_EMAIL_OR_PASSWORD")

    private fun signOut(call: Call): Reply {
        val cookies = kit.cookies
        if (kit.familyOf(call, cookies.sessionToken) == ErrorFamily.API) return Reply.json(200, SIGNED_OUT)
        val cleared = listOf(cookies.expire(cookies.sessionToken), cookies.expire(cookies.sessionData), cookies.expire(cookies.dontRemember))
        val signedOut = Reply.json(200, SIGNED_OUT, ErrorFamily.AUTH).withCookies(cleared)
        val token = kit.sessionToken(call) ?: return signedOut
        try {
            kit.limited(call, SignInPaths.SIGN_OUT, SESSION_WINDOW, SESSION_MAX)?.let { return it }
            rows.deleteSession(token)
        } catch (error: Exception) {
            Logs.failure("Sign-out failed.", error)
            return Reply.authError(503, "Sign-out failed. Try again.", "SIGN_OUT_FAILED")
        }
        return signedOut
    }

    private fun getSession(call: Call): Reply {
        // Exactly the eight methods and paths of today: HEAD is another method here.
        if (call.isHead) return Reply.NOT_FOUND_API
        val cookies = kit.cookies
        if (kit.familyOf(call, cookies.sessionToken) == ErrorFamily.API) return Reply.json(200, null)
        // Better Auth's own answers, which all carry Pragma; its rate limiter's 429 comes first and doesn't.
        val token = kit.sessionToken(call) ?: return noCache(Reply.json(200, null, ErrorFamily.AUTH))
        try {
            kit.limited(call, SignInPaths.GET_SESSION, SESSION_WINDOW, SESSION_MAX)?.let { return it }
        } catch (error: EarlyFailure) {
            return kit.earlyFailed(error)
        }
        val found = try {
            val row = rows.session(token)
            if (row != null && row.first.expiresAt.isBefore(call.now)) {
                rows.deleteSession(token)
                null
            } else {
                row
            }
        } catch (error: Exception) {
            Logs.failure("Unhandled API error.", error)
            return noCache(Reply.authError(500, "Failed to get session", "FAILED_TO_GET_SESSION"))
        }
        if (found == null) {
            return noCache(Reply.json(200, null, ErrorFamily.AUTH)).withCookies(
                listOf(cookies.expire(cookies.sessionToken), cookies.expire(cookies.sessionData), cookies.expire(cookies.dontRemember)),
            )
        }
        val (session, user) = found
        return noCache(Reply.json(200, obj("session" to session.json(), "user" to user.json()), ErrorFamily.AUTH))
    }

    private fun noCache(reply: Reply) = reply.withHeader("Pragma", "no-cache")

    companion object {
        private val SIGNED_OUT = obj("success" to true)
        val SIGN_IN_WINDOW: Duration = Duration.ofSeconds(10)
        const val SIGN_IN_MAX = 3
        val SESSION_WINDOW: Duration = Duration.ofSeconds(10)
        const val SESSION_MAX = 100
    }
}
