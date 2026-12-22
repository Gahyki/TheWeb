package com.gahyki.theweb.oidc

import com.gahyki.theweb.account.Account
import com.gahyki.theweb.account.AccountCheck
import com.gahyki.theweb.account.AccountResult
import com.gahyki.theweb.account.OwnAccountRows
import com.gahyki.theweb.config.Logs
import com.gahyki.theweb.config.OidcClient
import com.gahyki.theweb.config.OidcSettings
import com.gahyki.theweb.config.Settings
import com.gahyki.theweb.events.AuthEvent
import com.gahyki.theweb.events.AuthEventSink
import com.gahyki.theweb.events.EventKind
import com.gahyki.theweb.http.Call
import com.gahyki.theweb.http.FormCodec
import com.gahyki.theweb.http.Refusal
import com.gahyki.theweb.http.Reply
import com.gahyki.theweb.limits.PerIpLimiter
import com.gahyki.theweb.limits.SlotTable
import com.gahyki.theweb.limits.Slots
import com.gahyki.theweb.limits.WindowBudget
import com.gahyki.theweb.text.JsUri
import java.time.Clock
import java.time.Duration
import java.util.Base64

object OidcPaths {
    /** The routes' prefix, which is also the issuer's path. */
    const val BASE = OidcSettings.ISSUER_PATH
    const val DISCOVERY = "/.well-known/openid-configuration"
    const val JWKS = "/jwks"
    const val AUTHORIZE = "/authorize"
    const val TOKEN = "/token"
    const val USERINFO = "/userinfo"
    const val REVOKE = "/revoke"
}

/** An answer and the OAuth error code and client the sign-in log records with it. */
class Outcome(val reply: Reply, val code: String? = null, val client: String? = null)

/** The session check failed; it has logged why. */
class SessionUnavailable : RuntimeException("Session check failed.")

/** What the OpenID Connect routes share: client authentication, the limits, the names, the sign-in log and OAuth's answers. */
class OidcKit(
    val settings: Settings,
    val accounts: AccountCheck,
    private val ownRows: OwnAccountRows,
    val rows: OidcRows,
    private val sink: AuthEventSink,
    private val limiter: PerIpLimiter,
    private val slots: SlotTable,
    private val clock: Clock,
) {
    /** Whether the routes exist: both settings good and sign-in on. */
    val on: Boolean get() = settings.oidc != null

    val oidc: OidcSettings get() = settings.oidc ?: error("OpenID Connect is off.")

    fun refusal(status: Int, error: String, description: String, client: OidcClient? = null): Outcome =
        Outcome(Reply.oauthError(status, error, description), error, client?.id)

    fun tooMany(retryAfterSeconds: Long, client: OidcClient? = null): Outcome = Outcome(
        Reply.oauthError(429, UNAVAILABLE, "Too many requests. Please try again later.").withHeader("Retry-After", retryAfterSeconds.toString()),
        UNAVAILABLE,
        client?.id,
    )

    fun unavailable(client: OidcClient? = null): Outcome = refusal(503, UNAVAILABLE, "Sign-in is temporarily unavailable.", client)

    /** A failure other than the session check's: logged, then 503, with the client when it is known. */
    fun failed(endpoint: String, error: Exception, client: OidcClient? = null): Outcome {
        Logs.failure("OpenID Connect ${endpoint.removePrefix("/")} failed.", error)
        return unavailable(client)
    }

    /** A client's call: refusals add to counted rows in the sign-in log, successes to none. A failure answers 503. */
    fun served(endpoint: String, call: Call, work: () -> Outcome): Reply {
        val outcome = try {
            work()
        } catch (_: SessionUnavailable) {
            unavailable()
        } catch (error: Exception) {
            failed(endpoint, error)
        }
        val reply = outcome.reply
        if (reply.status >= 400) record(call, endpoint, outcome.client, reply.status, outcome.code, null, EventKind.COUNTED)
        return reply
    }

    fun own(call: Call, endpoint: String, client: OidcClient, status: Int, account: Account) =
        record(call, endpoint, client.id, status, null, account, EventKind.OWN)

    /** The pipeline's Host refusal on token and revoke. */
    fun refused(endpoint: String, refusal: Refusal) {
        sink.record(AuthEvent(logPath(endpoint, null), refusal.status, refusal.code, null, refusal.ip, refusal.userAgent, EventKind.COUNTED, refusal.at))
    }

    private fun record(call: Call, endpoint: String, client: String?, status: Int, code: String?, account: Account?, kind: EventKind) {
        sink.record(AuthEvent(logPath(endpoint, client), status, code, account?.role, call.ip, call.userAgent, kind, call.now))
    }

    sealed interface Authenticated {
        data class Client(val client: OidcClient) : Authenticated

        data class Refused(val outcome: Outcome) : Authenticated
    }

    /**
     * client_secret_basic, before anything else the request says: a failure counts against the
     * caller's IP, a success against the client alone, so no one else can use up its allowance.
     */
    fun authenticate(call: Call, endpoint: String, perClient: Int): Authenticated {
        val form = call.form.orEmpty()
        val header = call.header("Authorization")
        val credentials = basicCredentials(header)
        val client = credentials?.let { (id, secret) -> oidc.client(id)?.takeIf { it.secretMatches(secret) } }
        if (client == null || form["client_id"]?.let { it != client.id } == true) {
            limiter.consume(PerIpLimiter.key(call.ip, CLIENT_AUTH_BUCKET), WINDOW, CLIENT_AUTH_FAILURES)?.let { return Authenticated.Refused(tooMany(it)) }
            val refused = refusal(401, "invalid_client", "Client authentication failed.")
            // A challenge only to a caller that tried Basic, so a cross-site form never makes a browser ask.
            val reply = if (isBasic(header)) refused.reply.withHeader("WWW-Authenticate", "Basic realm=\"oauth2\"") else refused.reply
            return Authenticated.Refused(Outcome(reply, refused.code))
        }
        clientLimited(client.id, endpoint, perClient)?.let { return Authenticated.Refused(tooMany(it, client)) }
        if ("client_secret" in form) {
            return Authenticated.Refused(refusal(400, "invalid_request", "Send the client's credentials only in the Authorization header.", client))
        }
        return Authenticated.Client(client)
    }

    /** An authenticated client's calls to one endpoint, counted against that client alone, per clock minute. */
    fun clientLimited(clientId: String, endpoint: String, max: Int): Long? {
        val now = clock.millis()
        val minuteEnd = WindowBudget.windowEnd(now, WindowBudget.MINUTE)
        val key = "$CLIENT_KEY|$clientId|${logPath(endpoint, null)}|minute|$minuteEnd"
        return if (Slots.take(slots, key, max, minuteEnd)) null else WindowBudget.secondsUntil(minuteEnd, now)
    }

    /** A Bearer token that is no live access token, counted against the caller's IP. */
    fun unknownTokenLimited(call: Call): Long? = limiter.consume(PerIpLimiter.key(call.ip, UNKNOWN_TOKEN_BUCKET), WINDOW, UNKNOWN_TOKENS)

    fun perIp(call: Call, bucket: String, window: Duration, max: Int): Long? = limiter.consume(PerIpLimiter.key(call.ip, bucket), window, max)

    /** The session's account while it is admitted and still the grant's user; null when not; throws while it can't be read. */
    fun admitted(sessionId: String, userId: String): Account? = when (val checked = accounts.checkSession(sessionId)) {
        is AccountResult.Allowed -> checked.account.takeIf { it.id == userId }
        AccountResult.Refused.UNAVAILABLE -> throw SessionUnavailable()
        else -> null
    }

    /** With the profile scope, given_name and family_name, read afresh, once the account has set both; else none. */
    fun profileClaims(scope: String, account: Account): Map<String, String> {
        if (!Scopes.hasProfile(scope)) return emptyMap()
        val names = ownRows.names(account.id) ?: return emptyMap()
        val first = names.firstName ?: return emptyMap()
        val last = names.lastName ?: return emptyMap()
        return linkedMapOf("given_name" to first, "family_name" to last)
    }

    /** How the ID token and userinfo both end, in this order: email and email_verified with the email scope, the names given, then role. */
    fun accountClaims(scope: String, account: Account, profile: Map<String, String>): Map<String, Any?> {
        val claims = linkedMapOf<String, Any?>()
        if (Scopes.hasEmail(scope)) {
            claims["email"] = account.email
            claims["email_verified"] = account.emailVerified
        }
        claims.putAll(profile)
        claims["role"] = account.role.wire
        return claims
    }

    companion object {
        const val UNAVAILABLE = "temporarily_unavailable"
        val WINDOW: Duration = Duration.ofSeconds(60)
        const val CLIENT_AUTH_FAILURES = 10
        const val UNKNOWN_TOKENS = 10
        const val TOKEN_PER_CLIENT = 120
        const val USERINFO_PER_CLIENT = 120
        const val REVOKE_PER_CLIENT = 60
        private const val CLIENT_KEY = "oidc-client"
        const val CLIENT_AUTH_BUCKET = "/oauth2/client-auth"
        const val UNKNOWN_TOKEN_BUCKET = "/oauth2/unknown-token"

        /** The log's path: the route's path without /api, and the client once it is known. */
        fun logPath(endpoint: String, client: String?): String = "/oauth2$endpoint" + (client?.let { "?client_id=$it" } ?: "")

        fun isBasic(header: String?): Boolean = header != null && header.substringBefore(' ').equals("Basic", ignoreCase = true)

        /** The id and secret, each form-url-decoded (RFC 6749 section 2.3.1); null when the header isn't Basic or is malformed. */
        fun basicCredentials(header: String?): Pair<String, String>? {
            if (!isBasic(header)) return null
            val encoded = header!!.substringAfter(' ', "").trim()
            val bytes = try {
                Base64.getDecoder().decode(encoded)
            } catch (_: IllegalArgumentException) {
                return null
            }
            val text = JsUri.strictUtf8(bytes) ?: return null
            val colon = text.indexOf(':')
            if (colon < 0) return null
            val id = FormCodec.decodeComponent(text.substring(0, colon)) ?: return null
            val secret = FormCodec.decodeComponent(text.substring(colon + 1)) ?: return null
            return id to secret
        }

        fun bearer(header: String?): String? {
            if (header == null || !header.substringBefore(' ').equals("Bearer", ignoreCase = true)) return null
            return header.substringAfter(' ', "").trim().takeIf { OidcRows.TOKEN.matches(it) }
        }
    }
}
