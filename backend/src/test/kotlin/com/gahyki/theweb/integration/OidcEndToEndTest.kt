package com.gahyki.theweb.integration

import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.crypto.Totp
import com.gahyki.theweb.http.FormCodec
import com.gahyki.theweb.invites.InviteBook
import com.gahyki.theweb.json.JsonObject
import com.gahyki.theweb.json.JsonString
import com.gahyki.theweb.oidc.OidcHarness
import com.gahyki.theweb.oidc.OidcRows
import com.gahyki.theweb.oidc.TokenRoutes
import com.gahyki.theweb.support.Answer
import com.gahyki.theweb.support.LogCapture
import com.gahyki.theweb.support.MutableClock
import com.gahyki.theweb.support.RecordingMailer
import com.gahyki.theweb.support.SecretScan
import com.gahyki.theweb.support.TestApp
import com.gahyki.theweb.support.TestDatabase
import com.gahyki.theweb.support.TestEnv
import com.gahyki.theweb.support.TestKeys
import com.gahyki.theweb.support.TotpHelper.codeAt
import com.gahyki.theweb.support.WithOpenBudgets
import com.gahyki.theweb.support.WithRecordingMailer
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.BeforeAll
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestInstance
import java.security.SecureRandom
import java.util.Base64

/**
 * A relying party's whole sign-in through the real app, sign-in log and mailer: registration, the
 * detour through the sign-in page, the code, the tokens, userinfo, a refresh, and TheWeb's
 * sign-out ending it all; then what the rows and logs hold.
 */
@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class OidcEndToEndTest {
    private lateinit var database: TestDatabase
    private lateinit var app: TestApp
    private lateinit var logs: LogCapture
    private lateinit var clock: MutableClock

    private val random = SecureRandom()

    @BeforeAll
    fun start() {
        database = TestDatabase.fresh()
        app = TestApp.start(
            TestEnv.signIn(database, mapOf("TRUST_PROXY_HOPS" to "1") + OidcHarness.oidcEnv()),
            WithOpenBudgets::class.java,
            WithRecordingMailer::class.java,
        )
        logs = LogCapture()
        clock = app.bean()
    }

    @AfterAll
    fun stop() {
        app.close()
        logs.close()
        database.close()
    }

    private fun basic() = "Basic " + Base64.getEncoder().encodeToString("archive:${TestKeys.secret("archive")}".toByteArray())

    private fun server(path: String, form: List<Pair<String, String>>): Answer = app.client().send(
        "POST",
        path,
        FormCodec.encode(form).toByteArray(),
        mapOf("Content-Type" to "application/x-www-form-urlencoded", "Authorization" to basic(), "X-Forwarded-For" to "192.0.2.10"),
    )

    private fun bearer(path: String, token: String): Answer = app.client().get(path, mapOf("Authorization" to "Bearer $token", "X-Forwarded-For" to "192.0.2.10"))

    private fun text(answer: Answer, key: String) = ((answer.json() as JsonObject)[key] as JsonString).value

    private fun random() = Base64.getUrlEncoder().withoutPadding().encodeToString(ByteArray(32).also(random::nextBytes))

    @Test
    fun `a premium account signs in to a relying party through the sign-in page, and TheWeb's sign-out ends the app's grant`() {
        val secrets = ArrayList<String>()
        secrets += listOf(TestKeys.secret("archive"), OidcHarness.ARCHIVE_NEXT_SECRET, TestKeys.secret("other"))
        secrets += TestKeys.signing.pem().lines().filter { it.length == 64 }

        val discovery = app.client().get("/api/oauth2/.well-known/openid-configuration").json() as JsonObject
        val issuer = "${TestEnv.ORIGIN}/api/oauth2"
        assertThat(discovery["issuer"]).isEqualTo(JsonString(issuer))
        val endpoints = listOf("authorization_endpoint", "token_endpoint", "userinfo_endpoint", "jwks_uri", "revocation_endpoint")
            .associateWith { ((discovery[it] as JsonString).value).removePrefix(TestEnv.ORIGIN) }
        assertThat(endpoints.values).containsExactly("/api/oauth2/authorize", "/api/oauth2/token", "/api/oauth2/userinfo", "/api/oauth2/jwks", "/api/oauth2/revoke")
        val key = OidcHarness.publicKey(app.client().get(endpoints.getValue("jwks_uri")))

        // A premium account registers with its invite.
        val invite = app.bean<InviteBook>().create(TestEnv.OWNER_EMAIL, "premium@example.com", Role.PREMIUM, clock.instant())
        val password = "a premium account's long passphrase"
        val browser = Visitor(app.client())
        browser.post("/api/auth/register/check", mapOf("token" to invite.token))
        // Not the role label Better Auth's "name" holds, so only the name columns can give these claims.
        val names = mapOf("firstName" to "Ottoline", "lastName" to "Quarrington")
        val totpURI = browser.post("/api/auth/register/start", mapOf("token" to invite.token) + names).text("totpURI")
        val step = Totp.step(clock.millis())
        val finished = browser.post("/api/auth/register/finish", mapOf("token" to invite.token, "password" to password, "code" to codeAt(totpURI, step)) + names)
        assertThat(finished.status).`as`(finished.text).isEqualTo(200)
        secrets += listOf(invite.token, password, totpURI.substringAfter("secret=").substringBefore('&')) + finished.texts("backupCodes")

        // The relying party sends the browser to authorize; signed out, it goes to the sign-in page.
        val state = random()
        val nonce = random()
        val verifier = random()
        secrets += listOf(state, verifier)
        val request = listOf(
            "client_id" to "archive",
            "response_type" to "code",
            "scope" to "openid email profile",
            "redirect_uri" to OidcHarness.redirectOf("archive"),
            "state" to state,
            "nonce" to nonce,
            "code_challenge" to TokenRoutes.s256(verifier),
            "code_challenge_method" to "S256",
        )
        val detour = browser.get(endpoints.getValue("authorization_endpoint") + "?" + FormCodec.encode(request))
        assertThat(detour.status).isEqualTo(302)
        val location = detour.header("location")!!
        assertThat(location).startsWith("/sign-in#continue=")
        val held = location.removePrefix("/sign-in#continue=")
        assertThat(held).matches("[A-Za-z0-9._~%&=-]{1,6144}")
        assertThat((FormCodec.decode(held) as FormCodec.Result.Ok).fields).isEqualTo(request.toMap())

        // The page signs in with password and the next code, then sends the browser back with what it held.
        assertThat(browser.post("/api/auth/sign-in/email", mapOf("email" to "premium@example.com", "password" to password)).status).isEqualTo(200)
        assertThat(browser.post("/api/auth/two-factor/verify-totp", mapOf("code" to codeAt(totpURI, step + 1))).status).isEqualTo(200)
        val back = browser.get("/api/oauth2/authorize?$held")
        assertThat(back.status).isEqualTo(302)
        val callback = back.header("location")!!
        assertThat(callback).startsWith(OidcHarness.redirectOf("archive") + "?")
        val answer = (FormCodec.decode(callback.substringAfter('?')) as FormCodec.Result.Ok).fields
        assertThat(answer["state"]).isEqualTo(state)
        assertThat(answer["iss"]).isEqualTo(issuer)
        val code = answer.getValue("code")
        secrets += code

        // The relying party's server trades the code for tokens and checks the ID token.
        val exchanged = server(endpoints.getValue("token_endpoint"), listOf("grant_type" to "authorization_code", "code" to code, "redirect_uri" to OidcHarness.redirectOf("archive"), "code_verifier" to verifier))
        assertThat(exchanged.status).`as`(exchanged.text).isEqualTo(200)
        val access = text(exchanged, "access_token")
        val refresh = text(exchanged, "refresh_token")
        val idToken = text(exchanged, "id_token")
        secrets += listOf(access, refresh, idToken)
        val jwt = OidcHarness.readJwt(idToken, key)
        assertThat(jwt.signatureValid).isTrue()
        val claims = jwt.claims
        val userId = database.jdbc.sql("""select "id" from "user" where "email" = 'premium@example.com'""").query(String::class.java).single()
        assertThat(claims["iss"]).isEqualTo(JsonString(issuer))
        assertThat(claims["aud"]).isEqualTo(JsonString("archive"))
        assertThat(claims["sub"]).isEqualTo(JsonString(userId))
        assertThat(claims["nonce"]).isEqualTo(JsonString(nonce))
        assertThat(claims["role"]).isEqualTo(JsonString("premium"))
        assertThat(claims["email"]).isEqualTo(JsonString("premium@example.com"))
        assertThat(listOf(claims["given_name"], claims["family_name"])).containsExactly(JsonString("Ottoline"), JsonString("Quarrington"))
        assertThat(server(endpoints.getValue("token_endpoint"), listOf("grant_type" to "authorization_code", "code" to code, "redirect_uri" to OidcHarness.redirectOf("archive"), "code_verifier" to verifier)).status)
            .`as`("a code works once").isEqualTo(400)

        // The code's replay revoked that family, so the relying party signs in again: straight through this time.
        val again = browser.get("/api/oauth2/authorize?$held")
        val second = (FormCodec.decode(again.header("location")!!.substringAfter('?')) as FormCodec.Result.Ok).fields.getValue("code")
        secrets += second
        val tokens = server(endpoints.getValue("token_endpoint"), listOf("grant_type" to "authorization_code", "code" to second, "redirect_uri" to OidcHarness.redirectOf("archive"), "code_verifier" to verifier))
        assertThat(tokens.status).`as`(tokens.text).isEqualTo(200)
        val liveAccess = text(tokens, "access_token")
        val liveRefresh = text(tokens, "refresh_token")
        secrets += listOf(liveAccess, liveRefresh, text(tokens, "id_token"))

        val userinfoPath = endpoints.getValue("userinfo_endpoint")
        val userinfo = bearer(userinfoPath, liveAccess)
        assertThat(userinfo.text).isEqualTo("""{"sub":"$userId","email":"premium@example.com","email_verified":true,"given_name":"Ottoline","family_name":"Quarrington","role":"premium"}""")
        val refreshed = server(endpoints.getValue("token_endpoint"), listOf("grant_type" to "refresh_token", "refresh_token" to liveRefresh))
        assertThat(refreshed.status).`as`(refreshed.text).isEqualTo(200)
        val nextAccess = text(refreshed, "access_token")
        val nextRefresh = text(refreshed, "refresh_token")
        secrets += listOf(nextAccess, nextRefresh)
        assertThat(bearer(userinfoPath, nextAccess).status).isEqualTo(200)

        // Signing out of TheWeb deletes the session, and with it every grant it made.
        assertThat(browser.post("/api/auth/sign-out", emptyMap<String, Any?>()).status).isEqualTo(200)
        val ended = server(endpoints.getValue("token_endpoint"), listOf("grant_type" to "refresh_token", "refresh_token" to nextRefresh))
        assertThat(ended.status).isEqualTo(400)
        assertThat(text(ended, "error")).isEqualTo("invalid_grant")
        val gone = bearer(userinfoPath, nextAccess)
        assertThat(gone.status).isEqualTo(401)
        assertThat(gone.header("www-authenticate")).isEqualTo("Bearer error=\"invalid_token\"")
        assertThat(database.jdbc.sql("""select count(*) from "oidcRefreshToken"""").query(Int::class.java).single()).isZero()

        // The sign-in log: the codes the browser got as own rows, the refusals counted with OAuth's codes, and no alert for any of them.
        val rows = database.jdbc.sql("""select "path", "status", "code", "account", "count" from "authEvent" where "path" like '/oauth2/%'""")
            .query { r, _ -> listOf(r.getString(1), r.getInt(2), r.getString(3), r.getString(4), r.getInt(5)) }.list()
        assertThat(rows).containsExactlyInAnyOrder(
            listOf("/oauth2/authorize?client_id=archive", 302, null, "premium", 1),
            listOf("/oauth2/authorize?client_id=archive", 302, null, "premium", 1),
            listOf("/oauth2/token?client_id=archive", 400, "invalid_grant", null, 2),
            // The access token went with the session, so the call names no client.
            listOf("/oauth2/userinfo", 401, "invalid_token", null, 1),
        )
        assertThat(app.bean<RecordingMailer>().sent.map { it.subject }).containsExactly("New premium account registered")

        // No secret reaches a row it shouldn't, and none, nor any stored form or the names, reaches a log line.
        val stored = SecretScan.storedForms(database.jdbc) + listOf(code, second).map { OidcRows.hash(OidcRows.CODE, it) } +
            listOf(access, liveAccess, nextAccess).map { OidcRows.hash(OidcRows.ACCESS, it) } +
            listOf(refresh, liveRefresh, nextRefresh).map { OidcRows.hash(OidcRows.REFRESH, it) }
        assertThat(SecretScan.inRows(database.jdbc, secrets)).isEmpty()
        assertThat(SecretScan.inLogs(logs.lines, secrets + nonce + names.values, stored)).isEmpty()
    }
}
