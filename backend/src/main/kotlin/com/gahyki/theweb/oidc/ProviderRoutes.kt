package com.gahyki.theweb.oidc

import com.gahyki.theweb.account.AccountResult
import com.gahyki.theweb.config.OidcClient
import com.gahyki.theweb.http.BodyKind
import com.gahyki.theweb.http.Call
import com.gahyki.theweb.http.ErrorFamily
import com.gahyki.theweb.http.Guard
import com.gahyki.theweb.http.Reply
import com.gahyki.theweb.http.RouteSpec
import com.gahyki.theweb.json.obj

/** GET discovery and JWKS, which read no database, and GET /api/oauth2/userinfo. */
class ProviderRoutes(private val kit: OidcKit) {
    fun discovery() = get(OidcPaths.DISCOVERY) {
        val issuer = kit.oidc.issuer
        Reply.json(
            200,
            obj(
                "issuer" to issuer,
                "authorization_endpoint" to issuer + OidcPaths.AUTHORIZE,
                "token_endpoint" to issuer + OidcPaths.TOKEN,
                "userinfo_endpoint" to issuer + OidcPaths.USERINFO,
                "jwks_uri" to issuer + OidcPaths.JWKS,
                "revocation_endpoint" to issuer + OidcPaths.REVOKE,
                "response_types_supported" to listOf("code"),
                "response_modes_supported" to listOf("query"),
                "grant_types_supported" to listOf("authorization_code", "refresh_token"),
                "subject_types_supported" to listOf("public"),
                "id_token_signing_alg_values_supported" to listOf("RS256"),
                "scopes_supported" to Scopes.SUPPORTED,
                "token_endpoint_auth_methods_supported" to listOf("client_secret_basic"),
                "revocation_endpoint_auth_methods_supported" to listOf("client_secret_basic"),
                "code_challenge_methods_supported" to listOf("S256"),
                "claims_supported" to CLAIMS,
                "authorization_response_iss_parameter_supported" to true,
                "request_parameter_supported" to false,
                "request_uri_parameter_supported" to false,
            ),
        )
    }

    fun jwks() = get(OidcPaths.JWKS) { Reply.json(200, obj("keys" to listOf(kit.oidc.signingKey.jwk))) }

    fun userinfo() = get(OidcPaths.USERINFO) { call -> kit.served(OidcPaths.USERINFO, call) { userinfo(call) } }

    private fun get(path: String, handler: (Call) -> Reply) = RouteSpec(
        "GET",
        OidcPaths.BASE + path,
        ErrorFamily.API,
        BodyKind.None,
        needsSignIn = false,
        guard = Guard.NONE,
        enabled = { kit.on },
        handler = handler,
    )

    /** A Bearer access token alone; the session behind it is read live. */
    private fun userinfo(call: Call): Outcome {
        val row = OidcKit.bearer(call.header("Authorization"))?.let { kit.rows.accessToken(it, call.now) }
        val client = row?.let { kit.oidc.client(it.clientId) }
        if (row == null || client == null) {
            kit.unknownTokenLimited(call)?.let { return kit.tooMany(it) }
            return invalidToken(null)
        }
        // From here the client is known, so a failure's log row names it.
        return try {
            live(row, client)
        } catch (error: Exception) {
            kit.failed(OidcPaths.USERINFO, error, client)
        }
    }

    private fun live(row: AccessRow, client: OidcClient): Outcome {
        kit.clientLimited(client.id, OidcPaths.USERINFO, OidcKit.USERINFO_PER_CLIENT)?.let { return kit.tooMany(it, client) }
        return when (val checked = kit.accounts.checkSession(row.sessionId)) {
            is AccountResult.Allowed -> {
                val account = checked.account
                if (account.id != row.userId) return invalidToken(client.id)
                val claims = linkedMapOf<String, Any?>("sub" to account.id)
                claims.putAll(kit.accountClaims(row.scope, account, kit.profileClaims(row.scope, account)))
                Outcome(Reply.json(200, claims))
            }
            AccountResult.Refused.UNAVAILABLE -> kit.unavailable(client)
            else -> invalidToken(client.id)
        }
    }

    private fun invalidToken(client: String?) = Outcome(
        Reply.oauthError(401, INVALID_TOKEN, "The access token is not valid.").withHeader("WWW-Authenticate", "Bearer error=\"$INVALID_TOKEN\""),
        INVALID_TOKEN,
        client,
    )

    companion object {
        const val INVALID_TOKEN = "invalid_token"
        val CLAIMS = listOf("iss", "sub", "aud", "iat", "exp", "auth_time", "nonce", "email", "email_verified", "given_name", "family_name", "role")
    }
}
