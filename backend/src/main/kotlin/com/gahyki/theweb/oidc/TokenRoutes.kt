package com.gahyki.theweb.oidc

import com.gahyki.theweb.account.Account
import com.gahyki.theweb.config.OidcClient
import com.gahyki.theweb.crypto.SigningKey
import com.gahyki.theweb.http.BodyKind
import com.gahyki.theweb.http.Call
import com.gahyki.theweb.http.ErrorFamily
import com.gahyki.theweb.http.Guard
import com.gahyki.theweb.http.Reply
import com.gahyki.theweb.http.RouteSpec
import com.gahyki.theweb.validation.ConstantTime
import java.security.MessageDigest
import java.time.Instant

/** POST /api/oauth2/token and POST /api/oauth2/revoke, for confidential clients with client_secret_basic. */
class TokenRoutes(private val kit: OidcKit) {
    fun token() = RouteSpec(
        "POST",
        OidcPaths.BASE + OidcPaths.TOKEN,
        ErrorFamily.API,
        BodyKind.Form,
        needsSignIn = false,
        guard = Guard.HOST_ONLY,
        onRefused = { kit.refused(OidcPaths.TOKEN, it) },
        enabled = { kit.on },
    ) { call -> kit.served(OidcPaths.TOKEN, call) { token(call) }.withHeader("Pragma", "no-cache") }

    fun revoke() = RouteSpec(
        "POST",
        OidcPaths.BASE + OidcPaths.REVOKE,
        ErrorFamily.API,
        BodyKind.Form,
        needsSignIn = false,
        guard = Guard.HOST_ONLY,
        onRefused = { kit.refused(OidcPaths.REVOKE, it) },
        enabled = { kit.on },
    ) { call -> kit.served(OidcPaths.REVOKE, call) { revoke(call) } }

    private fun token(call: Call): Outcome {
        val client = when (val auth = kit.authenticate(call, OidcPaths.TOKEN, OidcKit.TOKEN_PER_CLIENT)) {
            is OidcKit.Authenticated.Refused -> return auth.outcome
            is OidcKit.Authenticated.Client -> auth.client
        }
        val form = call.form.orEmpty()
        return when (form["grant_type"]) {
            null -> kit.refusal(400, INVALID_REQUEST, "grant_type is required.", client)
            "authorization_code" -> codeGrant(call, client, form)
            "refresh_token" -> refreshGrant(call, client, form)
            else -> kit.refusal(400, "unsupported_grant_type", "Only authorization_code and refresh_token are supported.", client)
        }
    }

    private fun codeGrant(call: Call, client: OidcClient, form: Map<String, String>): Outcome {
        val code = form["code"] ?: return kit.refusal(400, INVALID_REQUEST, "code is required.", client)
        val redirectUri = form["redirect_uri"] ?: return kit.refusal(400, INVALID_REQUEST, "redirect_uri is required.", client)
        val verifier = form["code_verifier"] ?: return kit.refusal(400, INVALID_REQUEST, "code_verifier is required.", client)
        if (!VERIFIER.matches(verifier)) return kit.refusal(400, INVALID_REQUEST, "code_verifier must be 43 to 128 unreserved characters.", client)
        if (!OidcRows.TOKEN.matches(code)) return kit.refusal(400, INVALID_GRANT, CODE_REFUSED, client)
        val redeemed = kit.rows.redeemCode(code, client.id, call.now) { row ->
            val grant = row.grant
            // A wrong redirect or verifier uses the code up all the same.
            if (grant.redirectUri != redirectUri || !ConstantTime.equals(grant.codeChallenge, s256(verifier))) {
                null
            } else {
                kit.admitted(grant.sessionId, grant.userId)?.let { Admission(it to kit.profileClaims(grant.scope, it), it.sessionExpiresAt) }
            }
        }
        return when (redeemed) {
            is Redeemed.Issued -> {
                val grant = redeemed.code.grant
                val (account, profile) = redeemed.value
                val idToken = idToken(client, account, profile, grant, call.now)
                Outcome(answer(redeemed.tokens, grant.scope, idToken))
            }
            Redeemed.NotAdmitted, Redeemed.Replayed, Redeemed.Unknown -> kit.refusal(400, INVALID_GRANT, CODE_REFUSED, client)
        }
    }

    private fun refreshGrant(call: Call, client: OidcClient, form: Map<String, String>): Outcome {
        val token = form["refresh_token"] ?: return kit.refusal(400, INVALID_REQUEST, "refresh_token is required.", client)
        val scope = form["scope"]
        if (!OidcRows.TOKEN.matches(token)) return kit.refusal(400, INVALID_GRANT, REFRESH_REFUSED, client)
        var wrongScope = false
        val refreshed = kit.rows.refresh(token, client.id, call.now) { row ->
            if (scope != null && !sameScope(scope, row.scope)) {
                wrongScope = true
                null
            } else {
                kit.admitted(row.sessionId, row.userId)?.let { Admission(it, it.sessionExpiresAt) }
            }
        }
        return when (refreshed) {
            is Refreshed.Rotated -> Outcome(answer(refreshed.tokens, refreshed.token.scope, null))
            Refreshed.NotAdmitted ->
                if (wrongScope) kit.refusal(400, "invalid_scope", "scope must be the one first granted.", client) else kit.refusal(400, INVALID_GRANT, REFRESH_REFUSED, client)
            Refreshed.Reused, Refreshed.Refused -> kit.refusal(400, INVALID_GRANT, REFRESH_REFUSED, client)
        }
    }

    private fun revoke(call: Call): Outcome {
        val client = when (val auth = kit.authenticate(call, OidcPaths.REVOKE, OidcKit.REVOKE_PER_CLIENT)) {
            is OidcKit.Authenticated.Refused -> return auth.outcome
            is OidcKit.Authenticated.Client -> auth.client
        }
        val token = call.form.orEmpty()["token"] ?: return kit.refusal(400, INVALID_REQUEST, "token is required.", client)
        // RFC 7009: a token that isn't one is answered as revoked.
        if (!OidcRows.TOKEN.matches(token)) return Outcome(Reply.empty(200))
        return when (kit.rows.revoke(token, client.id, call.now)) {
            Revoked.FAMILY, Revoked.UNKNOWN -> Outcome(Reply.empty(200))
            Revoked.OTHER_CLIENT -> kit.refusal(400, INVALID_REQUEST, "The token was issued to another client.", client)
        }
    }

    private fun answer(tokens: IssuedTokens, scope: String, idToken: String?): Reply {
        val body = linkedMapOf<String, Any?>(
            "access_token" to tokens.accessToken,
            "token_type" to "Bearer",
            "expires_in" to OidcRows.ACCESS_SECONDS,
            "refresh_token" to tokens.refreshToken,
            "scope" to scope,
        )
        if (idToken != null) body["id_token"] = idToken
        return Reply.json(200, body)
    }

    /** Claims from the session check and the name read just made, never from the code's row. */
    private fun idToken(client: OidcClient, account: Account, profile: Map<String, String>, grant: CodeGrant, now: Instant): String {
        val issuedAt = now.epochSecond
        val claims = linkedMapOf<String, Any?>(
            "iss" to kit.oidc.issuer,
            "sub" to account.id,
            "aud" to client.id,
            "iat" to issuedAt,
            "exp" to issuedAt + ID_TOKEN_SECONDS,
            "auth_time" to account.sessionCreatedAt.epochSecond,
            "nonce" to grant.nonce,
        )
        if (Scopes.hasEmail(grant.scope)) {
            claims["email"] = account.email
            claims["email_verified"] = account.emailVerified
        }
        claims.putAll(profile)
        claims["role"] = account.role.wire
        return Jws.sign(kit.oidc.signingKey, claims)
    }

    companion object {
        const val INVALID_REQUEST = "invalid_request"
        const val INVALID_GRANT = "invalid_grant"
        const val ID_TOKEN_SECONDS = 300L
        private const val CODE_REFUSED = "The code is not valid."
        private const val REFRESH_REFUSED = "The refresh token is not valid."

        /** RFC 7636's code_verifier. */
        val VERIFIER = Regex("[A-Za-z0-9._~-]{43,128}")

        fun s256(verifier: String): String = SigningKey.base64Url(MessageDigest.getInstance("SHA-256").digest(verifier.toByteArray(Charsets.US_ASCII)))

        private fun sameScope(asked: String, granted: String): Boolean = Scopes.parse(asked)?.toSet() == granted.split(' ').toSet()
    }
}

/** The scopes this provider grants: openid, and email and profile when asked for. */
object Scopes {
    const val OPENID = "openid"
    const val EMAIL = "email"
    const val PROFILE = "profile"

    /** Every scope there is, in the order a grant names them. */
    val SUPPORTED = listOf(OPENID, EMAIL, PROFILE)

    /** RFC 6749 section 3.3's scope-tokens, one space apart; null when malformed. */
    fun parse(text: String): List<String>? {
        val tokens = text.split(' ')
        return tokens.takeIf { all -> all.all { token -> token.isNotEmpty() && token.all { it in '!'..'~' && it != '"' && it != '\\' } } }
    }

    /** The asked scopes this provider has, in SUPPORTED's order; unknown ones are dropped. */
    fun granted(asked: List<String>): String = SUPPORTED.filter { it in asked }.joinToString(" ")

    fun hasEmail(scope: String): Boolean = EMAIL in scope.split(' ')

    fun hasProfile(scope: String): Boolean = PROFILE in scope.split(' ')
}
