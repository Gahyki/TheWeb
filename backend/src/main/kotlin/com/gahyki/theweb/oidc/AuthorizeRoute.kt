package com.gahyki.theweb.oidc

import com.gahyki.theweb.account.AccountResult
import com.gahyki.theweb.config.Logs
import com.gahyki.theweb.config.OidcClient
import com.gahyki.theweb.http.BodyKind
import com.gahyki.theweb.http.Call
import com.gahyki.theweb.http.ErrorFamily
import com.gahyki.theweb.http.FormCodec
import com.gahyki.theweb.http.Guard
import com.gahyki.theweb.http.Reply
import com.gahyki.theweb.http.RouteSpec
import java.time.Duration

/** The authorize request once its parameters are checked: only these go into a code or the sign-in page's continue value. */
data class AuthorizeRequest(
    val client: OidcClient,
    val redirectUri: String,
    val scope: String,
    val state: String,
    val nonce: String,
    val codeChallenge: String,
) {
    /** The query the sign-in page sends back to authorize, in a fixed order, every value encoded. */
    fun canonical(): String = FormCodec.encode(
        listOf(
            "response_type" to "code",
            "client_id" to client.id,
            "redirect_uri" to redirectUri,
            "scope" to scope,
            "state" to state,
            "nonce" to nonce,
            "code_challenge" to codeChallenge,
            "code_challenge_method" to "S256",
        ),
    )

    override fun toString(): String = "AuthorizeRequest(client=${client.id}, scope=$scope)"
}

/**
 * GET /api/oauth2/authorize: the code flow with PKCE S256 for a first-party app, with no consent
 * screen. A bad client_id or redirect_uri is never redirected to; other errors go back to the
 * redirect_uri with error, state and iss (RFC 9207).
 */
class AuthorizeRoute(private val kit: OidcKit) {
    fun route() = RouteSpec(
        "GET",
        OidcPaths.BASE + OidcPaths.AUTHORIZE,
        ErrorFamily.API,
        BodyKind.None,
        needsSignIn = false,
        guard = Guard.NONE,
        enabled = { kit.on },
        handler = ::authorize,
    )

    private fun authorize(call: Call): Reply {
        if (call.isHead) return Reply.NOT_FOUND_API
        val fields = when (val query = FormCodec.decodeQuery(call.request.queryString)) {
            is FormCodec.Result.Ok -> query.fields
            is FormCodec.Result.Refused -> return NOT_VALID
        }
        val client = fields["client_id"]?.let(kit.oidc::client) ?: return NOT_VALID
        val redirectUri = fields["redirect_uri"]?.takeIf { it in client.redirectUris } ?: return NOT_VALID
        val state = fields["state"]?.takeIf(::isShortVisible)
        val back = Back(redirectUri, state)
        val request = when (val checked = check(fields, client, redirectUri, state)) {
            is Checked.Error -> return back.error(checked.error)
            is Checked.Ok -> checked.request
        }
        val prompt = fields["prompt"]
        promptError(prompt)?.let { return back.error(it) }
        return try {
            when (val account = kit.accounts.check(call)) {
                is AccountResult.Allowed -> issue(call, request, account, back)
                AccountResult.Refused.SIGNED_OUT, AccountResult.Refused.TWO_FACTOR_REQUIRED ->
                    if (prompt == "none") back.error("login_required") else toSignIn(request, back)
                AccountResult.Refused.NOT_ALLOWED -> back.error("access_denied")
                AccountResult.Refused.UNAVAILABLE, AccountResult.Refused.NOT_CONFIGURED -> back.error(OidcKit.UNAVAILABLE)
            }
        } catch (error: Exception) {
            Logs.failure("OpenID Connect authorize failed.", error)
            back.error(OidcKit.UNAVAILABLE)
        }
    }

    private fun issue(call: Call, request: AuthorizeRequest, allowed: AccountResult.Allowed, back: Back): Reply {
        if (kit.perIp(call, OidcKit.logPath(OidcPaths.AUTHORIZE, null), WINDOW, PER_IP) != null) return back.error(OidcKit.UNAVAILABLE)
        val account = allowed.account
        val grant = CodeGrant(request.client.id, request.redirectUri, request.scope, request.nonce, request.codeChallenge, account.id, account.sessionId)
        val code = kit.rows.createCode(grant, call.now)
        val reply = back.with(listOf("code" to code, "state" to request.state, "iss" to kit.oidc.issuer))
        kit.own(call, OidcPaths.AUTHORIZE, request.client, reply.status, account)
        return reply
    }

    private fun toSignIn(request: AuthorizeRequest, back: Back): Reply {
        val canonical = request.canonical()
        if (canonical.length > MAX_CONTINUE) return back.error("invalid_request")
        return found("$SIGN_IN#$CONTINUE_FRAGMENT=$canonical")
    }

    private sealed interface Checked {
        data class Ok(val request: AuthorizeRequest) : Checked

        data class Error(val error: String) : Checked
    }

    private fun check(fields: Map<String, String>, client: OidcClient, redirectUri: String, state: String?): Checked {
        fun error(code: String) = Checked.Error(code)
        val responseType = fields["response_type"] ?: return error("invalid_request")
        if (responseType != "code") return error("unsupported_response_type")
        if ("request" in fields) return error("request_not_supported")
        if ("request_uri" in fields) return error("request_uri_not_supported")
        if ("registration" in fields) return error("registration_not_supported")
        if (fields["response_mode"]?.let { it != "query" } == true) return error("invalid_request")
        if (state == null) return error("invalid_request")
        val asked = fields["scope"]?.let(Scopes::parse) ?: return error("invalid_scope")
        if (Scopes.OPENID !in asked) return error("invalid_scope")
        val scope = if (Scopes.EMAIL in asked) "${Scopes.OPENID} ${Scopes.EMAIL}" else Scopes.OPENID
        val nonce = fields["nonce"]?.takeIf(::isShortVisible) ?: return error("invalid_request")
        if (fields["code_challenge_method"] != "S256") return error("invalid_request")
        val challenge = fields["code_challenge"]?.takeIf { TokenRoutes.VERIFIER.matches(it) } ?: return error("invalid_request")
        if ("max_age" in fields) return error("invalid_request")
        return Checked.Ok(AuthorizeRequest(client, redirectUri, scope, state, nonce, challenge))
    }

    /** Only `none` is taken: there is no consent screen, and a sign-in can't be asked for again here. */
    private fun promptError(prompt: String?): String? {
        if (prompt == null || prompt == "none") return null
        val values = Scopes.parse(prompt) ?: return "invalid_request"
        if ("none" in values || values.any { it !in PROMPTS }) return "invalid_request"
        return when {
            "login" in values -> "login_required"
            "consent" in values -> "consent_required"
            else -> "account_selection_required"
        }
    }

    /** The client's redirect_uri, with what the answer adds to its query. */
    private inner class Back(private val redirectUri: String, private val state: String?) {
        fun with(parameters: List<Pair<String, String>>): Reply {
            val separator = when {
                '?' !in redirectUri -> "?"
                redirectUri.endsWith('?') || redirectUri.endsWith('&') -> ""
                else -> "&"
            }
            return found(redirectUri + separator + FormCodec.encode(parameters))
        }

        fun error(code: String): Reply = with(listOfNotNull("error" to code, state?.let { "state" to it }, "iss" to kit.oidc.issuer))
    }

    companion object {
        const val SIGN_IN = "/sign-in"
        const val CONTINUE_FRAGMENT = "continue"

        /** The longest continue value the sign-in page takes. */
        const val MAX_CONTINUE = 6144
        private const val MAX_SHORT = 512
        val WINDOW: Duration = Duration.ofSeconds(10)
        const val PER_IP = 10
        private val PROMPTS = setOf("none", "login", "consent", "select_account")

        val NOT_VALID: Reply get() = Reply.text(400, "This sign-in request isn't valid.")

        private fun found(location: String): Reply = Reply.empty(302).withHeader("Location", location)

        /** state and nonce: 1 to 512 visible ASCII characters. */
        fun isShortVisible(value: String): Boolean = value.length in 1..MAX_SHORT && value.all { it in '!'..'~' }
    }
}
