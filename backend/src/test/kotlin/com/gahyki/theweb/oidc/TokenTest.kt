package com.gahyki.theweb.oidc

import com.gahyki.theweb.events.EventKind
import com.gahyki.theweb.json.JsonObject
import com.gahyki.theweb.json.JsonString
import com.gahyki.theweb.limits.WindowBudget
import com.gahyki.theweb.oidc.OidcHarness.Companion.ARCHIVE
import com.gahyki.theweb.oidc.OidcHarness.Companion.ARCHIVE_NEXT_SECRET
import com.gahyki.theweb.oidc.OidcHarness.Companion.OTHER
import com.gahyki.theweb.oidc.OidcHarness.Companion.redirectOf
import com.gahyki.theweb.support.Answer
import com.gahyki.theweb.support.RecordingAuthEventSink
import com.gahyki.theweb.support.TestDatabase
import com.gahyki.theweb.support.TestKeys
import com.gahyki.theweb.support.WithRecordingSink
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestInstance
import java.time.Duration
import java.util.Base64

@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class TokenTest {
    private val database = TestDatabase.fresh()
    private val harness = OidcHarness(database, WithRecordingSink::class.java)
    private val sink: RecordingAuthEventSink = harness.app.bean()
    private val key by lazy { OidcHarness.publicKey(harness.client.get("/api/oauth2/jwks")) }

    @AfterAll
    fun stop() {
        harness.close()
        database.close()
    }

    @BeforeEach
    fun nextMinute() {
        harness.later(Duration.ofSeconds(61))
        sink.events.clear()
    }

    private fun error(answer: Answer): String? = ((answer.json() as JsonObject)["error"] as? JsonString)?.value

    private fun assertRefused(answer: Answer, status: Int, error: String) {
        assertThat(answer.status).`as`(answer.text).isEqualTo(status)
        assertThat(answer.header("content-type")).startsWith("application/json")
        assertThat(error(answer)).isEqualTo(error)
        assertThat((answer.json() as JsonObject).fields.keys).containsExactly("error", "error_description")
    }

    private fun setRole(who: OidcHarness.Person, role: String) =
        database.jdbc.sql("""update "user" set "role" = ? where "id" = ?""").params(role, who.id).update()

    private fun endSession(who: OidcHarness.Person) = database.jdbc.sql("""delete from "session" where "id" = ?""").param(who.sessionId).update()

    private fun setNames(who: OidcHarness.Person, first: String?, last: String?) =
        database.jdbc.sql("""update "user" set "firstName" = ?, "lastName" = ? where "id" = ?""").params(listOf(first, last, who.id)).update()

    private fun claimsOf(tokens: OidcHarness.Tokens) = OidcHarness.readJwt(tokens.idToken!!, key).claims

    /** Runs `work` while `column` of `table` is renamed, so a read of it fails, then renames it back. */
    private fun withColumnRenamed(table: String, column: String, work: () -> Unit) {
        database.jdbc.sql("""alter table "$table" rename column "$column" to "${column}Gone"""").update()
        try {
            work()
        } finally {
            database.jdbc.sql("""alter table "$table" rename column "${column}Gone" to "$column"""").update()
        }
    }

    @Test
    fun `the code grant answers Bearer tokens and an ID token signed with the JWKS key, with no-store and Pragma`() {
        val who = harness.signedIn("premium")
        val authTime = harness.now.epochSecond
        // auth_time is the sign-in's, not the code's.
        harness.later(Duration.ofMinutes(3))
        val started = harness.code(who)
        val answer = harness.exchange(started)
        assertThat(answer.status).`as`(answer.text).isEqualTo(200)
        assertThat(answer.header("cache-control")).isEqualTo("no-store")
        assertThat(answer.header("pragma")).isEqualTo("no-cache")
        val tokens = harness.tokensOf(answer)
        assertThat(tokens.body.fields.keys).containsExactly("access_token", "token_type", "expires_in", "refresh_token", "scope", "id_token")
        assertThat(answer.text).contains(""""token_type":"Bearer","expires_in":600,""").contains(""""scope":"openid email",""")
        assertThat(listOf(tokens.access, tokens.refresh)).allMatch { OidcRows.TOKEN.matches(it) }
        val jwt = OidcHarness.readJwt(tokens.idToken!!, key)
        assertThat(jwt.signatureValid).isTrue()
        assertThat(jwt.header).isEqualTo("""{"alg":"RS256","kid":"${TestKeys.signing.kid}","typ":"JWT"}""")
        val iat = harness.now.epochSecond
        assertThat(jwt.payload).isEqualTo(
            """{"iss":"${harness.issuer}","sub":"${who.id}","aud":"archive","iat":$iat,"exp":${iat + 300},"auth_time":$authTime,""" +
                """"nonce":"nonce-1","email":"${who.email}","email_verified":true,"role":"premium"}""",
        )
        // The other client's ID token is for it alone, and without the email scope it has no email.
        val openidOnly = harness.issue(harness.signedIn("member"), OTHER, "openid")
        val claims = OidcHarness.readJwt(openidOnly.idToken!!, key).claims
        assertThat(claims.fields.keys).containsExactly("iss", "sub", "aud", "iat", "exp", "auth_time", "nonce", "role")
        assertThat(claims["aud"]).isEqualTo(JsonString(OTHER))
        assertThat(openidOnly.body["scope"]).isEqualTo(JsonString("openid"))
        assertThat(sink.events.filter { it.kind == EventKind.COUNTED }).isEmpty()
    }

    @Test
    fun `client authentication comes first, and a failure is 401 invalid_client, with a Basic challenge only to a Basic caller, and uses nothing up`() {
        val who = harness.signedIn()
        val started = harness.code(who)
        val form = listOf("grant_type" to "authorization_code", "code" to started.code, "redirect_uri" to redirectOf(ARCHIVE), "code_verifier" to started.pkce.verifier)
        val basicCases = mapOf(
            "wrong secret" to harness.basic(ARCHIVE, TestKeys.secret(OTHER)),
            "unknown client" to harness.basic("nope", TestKeys.secret("nope")),
            "another client's secret for its id" to harness.basic(OTHER, TestKeys.secret(ARCHIVE)),
            "no colon" to "Basic " + Base64.getEncoder().encodeToString(ARCHIVE.toByteArray()),
            "not base64" to "Basic !!!",
        )
        for ((name, authorization) in basicCases) {
            val answer = harness.token(form, authorization = authorization)
            assertRefused(answer, 401, "invalid_client")
            assertThat(answer.header("www-authenticate")).`as`(name).isEqualTo("Basic realm=\"oauth2\"")
            assertThat(answer.header("pragma")).isEqualTo("no-cache")
        }
        for ((name, authorization) in mapOf("no Authorization" to null, "Bearer" to "Bearer ${"A".repeat(43)}")) {
            val answer = harness.token(form, authorization = authorization)
            assertRefused(answer, 401, "invalid_client")
            assertThat(answer.header("www-authenticate")).`as`(name).isNull()
        }
        // The secret in the body is never a way in.
        assertRefused(harness.token(form + listOf("client_id" to ARCHIVE, "client_secret" to TestKeys.secret(ARCHIVE)), authorization = null), 401, "invalid_client")
        assertRefused(harness.token(form + ("client_id" to OTHER)), 401, "invalid_client")
        assertThat(sink.events.filter { it.kind == EventKind.COUNTED }).hasSize(basicCases.size + 4).allMatch {
            it.path == "/oauth2/token" && it.code == "invalid_client" && it.status == 401 && it.kind == EventKind.COUNTED && it.account == null
        }
        assertRefused(harness.token(form + ("client_secret" to TestKeys.secret(ARCHIVE))), 400, "invalid_request")
        // None of that used the code; a matching body client_id is fine.
        assertThat(harness.token(form + ("client_id" to ARCHIVE)).status).isEqualTo(200)
    }

    @Test
    fun `both of a client's secrets work, as during a rotation, and the id and secret are form-url-decoded`() {
        val who = harness.signedIn()
        assertThat(harness.token(listOf("grant_type" to "authorization_code", "code" to harness.code(who).code), authorization = harness.basic(ARCHIVE, ARCHIVE_NEXT_SECRET)).let(::error))
            .isEqualTo("invalid_request")
        val started = harness.code(who)
        val encodedId = "Basic " + Base64.getEncoder().encodeToString("%61rchive:${TestKeys.secret(ARCHIVE)}".toByteArray())
        val form = listOf("grant_type" to "authorization_code", "code" to started.code, "redirect_uri" to redirectOf(ARCHIVE), "code_verifier" to started.pkce.verifier)
        assertThat(harness.token(form, authorization = encodedId).status).isEqualTo(200)
    }

    @Test
    fun `a missing or unknown grant_type and missing or malformed code parameters are refused before the code is touched`() {
        val who = harness.signedIn()
        val started = harness.code(who)
        val full = listOf("grant_type" to "authorization_code", "code" to started.code, "redirect_uri" to redirectOf(ARCHIVE), "code_verifier" to started.pkce.verifier)
        assertRefused(harness.token(full.drop(1)), 400, "invalid_request")
        assertRefused(harness.token(listOf("grant_type" to "password") + full.drop(1)), 400, "unsupported_grant_type")
        assertRefused(harness.token(listOf("grant_type" to "client_credentials")), 400, "unsupported_grant_type")
        for (name in listOf("code", "redirect_uri", "code_verifier")) {
            assertRefused(harness.token(full.filter { it.first != name }), 400, "invalid_request")
        }
        assertRefused(harness.token(full.map { if (it.first == "code_verifier") it.first to "short" else it }), 400, "invalid_request")
        assertRefused(harness.token(full.map { if (it.first == "code") it.first to "not-a-code" else it }), 400, "invalid_grant")
        assertThat(sink.events.filter { it.kind == EventKind.COUNTED }.map { it.path }).hasSize(8).containsOnly("/oauth2/token?client_id=archive")
        assertThat(harness.exchange(started).status).isEqualTo(200)
    }

    @Test
    fun `a wrong redirect_uri or code_verifier is invalid_grant and uses the code up`() {
        val who = harness.signedIn()
        val wrongRedirect = harness.code(who)
        assertRefused(harness.exchange(wrongRedirect, redirectUri = redirectOf(ARCHIVE) + "?x=1"), 400, "invalid_grant")
        assertRefused(harness.exchange(wrongRedirect), 400, "invalid_grant")
        val wrongVerifier = harness.code(who)
        assertRefused(harness.exchange(wrongVerifier, verifier = harness.pkce().verifier), 400, "invalid_grant")
        assertRefused(harness.exchange(wrongVerifier), 400, "invalid_grant")
        assertThat(harness.count("""select count(*) from "oidcRefreshToken" where "sessionId" = ?""", who.sessionId)).isZero()
    }

    @Test
    fun `another client's code is invalid_grant and changes nothing, so its own client can still use it`() {
        val who = harness.signedIn()
        val started = harness.code(who)
        assertRefused(harness.exchange(started, clientId = OTHER, redirectUri = redirectOf(ARCHIVE)), 400, "invalid_grant")
        assertRefused(harness.exchange(started, clientId = OTHER), 400, "invalid_grant")
        assertThat(sink.events.filter { it.kind == EventKind.COUNTED }.map { it.path }).containsExactly("/oauth2/token?client_id=other", "/oauth2/token?client_id=other")
        assertThat(harness.exchange(started).status).isEqualTo(200)
    }

    @Test
    fun `a replayed code revokes what its first exchange issued`() {
        val who = harness.signedIn()
        val started = harness.code(who)
        val tokens = harness.tokensOf(harness.exchange(started))
        assertRefused(harness.exchange(started), 400, "invalid_grant")
        assertRefused(harness.refresh(tokens.refresh), 400, "invalid_grant")
        assertThat(harness.userinfo(tokens.access).status).isEqualTo(401)
    }

    @Test
    fun `the code exchange reads the account afresh - a role change shows, a refused account or an ended session gets invalid_grant`() {
        val who = harness.signedIn("premium")
        val started = harness.code(who)
        setRole(who, "member")
        val tokens = harness.tokensOf(harness.exchange(started))
        assertThat(OidcHarness.readJwt(tokens.idToken!!, key).claims["role"]).isEqualTo(JsonString("member"))

        val refused = harness.code(who)
        setRole(who, "owner")
        assertRefused(harness.exchange(refused), 400, "invalid_grant")
        setRole(who, "premium")
        assertRefused(harness.exchange(refused), 400, "invalid_grant")

        val brief = harness.signedIn(lifetime = Duration.ofSeconds(30))
        val late = harness.code(brief)
        harness.later(Duration.ofSeconds(31))
        assertRefused(harness.exchange(late), 400, "invalid_grant")

        val gone = harness.signedIn()
        val orphan = harness.code(gone)
        endSession(gone)
        assertRefused(harness.exchange(orphan), 400, "invalid_grant")
    }

    @Test
    fun `refresh rotates the family, keeps the scope, gives no ID token, and takes only the same scope`() {
        val who = harness.signedIn()
        val first = harness.issue(who)
        val wrong = harness.refresh(first.refresh, scope = "openid")
        assertRefused(wrong, 400, "invalid_scope")
        assertThat(wrong.header("pragma")).isEqualTo("no-cache")
        assertRefused(harness.refresh(first.refresh, scope = "openid  email"), 400, "invalid_scope")
        // That changed nothing: the token still rotates, here with the same scope in another order.
        val second = harness.tokensOf(harness.refresh(first.refresh, scope = "email openid"))
        assertThat(second.idToken).isNull()
        assertThat(second.body.fields.keys).containsExactly("access_token", "token_type", "expires_in", "refresh_token", "scope")
        assertThat(second.body["scope"]).isEqualTo(JsonString("openid email"))
        assertThat(second.refresh).isNotEqualTo(first.refresh)
        assertThat(harness.userinfo(second.access).status).isEqualTo(200)
        assertThat(harness.tokensOf(harness.refresh(second.refresh)).refresh).isNotEqualTo(second.refresh)
        assertRefused(harness.refresh("A".repeat(42)), 400, "invalid_grant")
        assertRefused(harness.token(listOf("grant_type" to "refresh_token")), 400, "invalid_request")
    }

    @Test
    fun `refresh reads the account afresh - a refused account or an unfinished sign-in gets invalid_grant and changes nothing`() {
        val who = harness.signedIn("premium")
        val tokens = harness.issue(who)
        setRole(who, "owner")
        assertRefused(harness.refresh(tokens.refresh), 400, "invalid_grant")
        setRole(who, "premium")
        database.jdbc.sql("""update "session" set "twoFactorVerified" = false where "id" = ?""").param(who.sessionId).update()
        assertRefused(harness.refresh(tokens.refresh), 400, "invalid_grant")
        assertThat(harness.userinfo(tokens.access).status).isEqualTo(401)
        database.jdbc.sql("""update "session" set "twoFactorVerified" = true where "id" = ?""").param(who.sessionId).update()
        val next = harness.tokensOf(harness.refresh(tokens.refresh))
        assertThat(harness.userinfo(next.access).text).contains(""""role":"premium"""")
    }

    @Test
    fun `D4 a lost answer - the parent again while its child is unused gets a new token, and the next refresh works`() {
        val who = harness.signedIn()
        val first = harness.issue(who)
        val lost = harness.tokensOf(harness.refresh(first.refresh))
        val again = harness.tokensOf(harness.refresh(first.refresh))
        assertThat(again.refresh).isNotEqualTo(lost.refresh)
        assertThat(harness.tokensOf(harness.refresh(again.refresh)).refresh).isNotEmpty()
        assertThat(harness.userinfo(again.access).status).isEqualTo(200)
    }

    @Test
    fun `D4 true reuse - the parent after its child was used revokes the whole family`() {
        val who = harness.signedIn()
        val first = harness.issue(who)
        val child = harness.tokensOf(harness.refresh(first.refresh))
        val grandchild = harness.tokensOf(harness.refresh(child.refresh))
        assertRefused(harness.refresh(first.refresh), 400, "invalid_grant")
        assertRefused(harness.refresh(grandchild.refresh), 400, "invalid_grant")
        assertThat(harness.userinfo(grandchild.access).status).isEqualTo(401)
        // A family is one sign-in to one client: another family of the same session is untouched.
        val other = harness.issue(who)
        assertThat(harness.refresh(other.refresh).status).isEqualTo(200)
    }

    @Test
    fun `D4 true reuse revokes the whole family whatever scope it asks for`() {
        val who = harness.signedIn()
        val first = harness.issue(who)
        val child = harness.tokensOf(harness.refresh(first.refresh))
        val grandchild = harness.tokensOf(harness.refresh(child.refresh))
        assertRefused(harness.refresh(first.refresh, scope = "openid"), 400, "invalid_grant")
        assertRefused(harness.refresh(grandchild.refresh), 400, "invalid_grant")
        assertThat(harness.userinfo(grandchild.access).status).isEqualTo(401)
    }

    @Test
    fun `each refresh token, from the code or from a refresh, ends when its session does`() {
        val who = harness.signedIn(lifetime = Duration.ofHours(5))
        val sessionEnd = database.jdbc.sql("""select "expiresAt" from "session" where "id" = ?""").param(who.sessionId).query { r, _ -> r.getTimestamp(1).toInstant() }.single()
        fun end(refreshToken: String) = database.jdbc.sql("""select "expiresAt" from "oidcRefreshToken" where "tokenHash" = ?""")
            .param(OidcRows.hash(OidcRows.REFRESH, refreshToken)).query { r, _ -> r.getTimestamp(1).toInstant() }.single()
        val first = harness.issue(who)
        harness.later(Duration.ofMinutes(10))
        val second = harness.tokensOf(harness.refresh(first.refresh))
        assertThat(listOf(end(first.refresh), end(second.refresh))).containsExactly(sessionEnd, sessionEnd)
    }

    @Test
    fun `another client's refresh token is invalid_grant and changes nothing`() {
        val who = harness.signedIn()
        val tokens = harness.issue(who)
        assertRefused(harness.refresh(tokens.refresh, clientId = OTHER), 400, "invalid_grant")
        assertThat(harness.refresh(tokens.refresh).status).isEqualTo(200)
    }

    @Test
    fun `a session that ends, by its time or by sign-out, ends refresh and userinfo with it`() {
        val brief = harness.signedIn(lifetime = Duration.ofMinutes(5))
        val tokens = harness.issue(brief)
        harness.later(Duration.ofMinutes(5).plusSeconds(1))
        assertRefused(harness.refresh(tokens.refresh), 400, "invalid_grant")
        assertThat(harness.userinfo(tokens.access).status).isEqualTo(401)

        val who = harness.signedIn()
        val live = harness.issue(who)
        endSession(who)
        assertRefused(harness.refresh(live.refresh), 400, "invalid_grant")
        assertThat(harness.userinfo(live.access).status).isEqualTo(401)
    }

    @Test
    fun `userinfo answers the live account, email fields only with the email scope, and a role change shows at once`() {
        val who = harness.signedIn("premium")
        val tokens = harness.issue(who)
        val answer = harness.userinfo(tokens.access)
        assertThat(answer.status).isEqualTo(200)
        assertThat(answer.text).isEqualTo("""{"sub":"${who.id}","email":"${who.email}","email_verified":true,"role":"premium"}""")
        assertThat(answer.header("cache-control")).isEqualTo("no-store")
        setRole(who, "member")
        assertThat(harness.userinfo(tokens.access).text).isEqualTo("""{"sub":"${who.id}","email":"${who.email}","email_verified":true,"role":"member"}""")
        setRole(who, "owner")
        assertThat(harness.userinfo(tokens.access).status).isEqualTo(401)
        setRole(who, "premium")
        val openid = harness.issue(who, OTHER, "openid")
        assertThat(harness.userinfo(openid.access).text).isEqualTo("""{"sub":"${who.id}","role":"premium"}""")
        assertThat(sink.events.filter { it.status == 200 }).isEmpty()
    }

    @Test
    fun `with the profile scope the ID token and userinfo carry given_name and family_name before the role, once the account has set both`() {
        val who = harness.signedIn("premium")
        // A name may hold any printable ASCII, so these need JSON's escapes.
        setNames(who, "Zoë \"Zo\"", "O'Brien\\Smith")
        val tokens = harness.issue(who, scope = "openid email profile")
        assertThat(tokens.body["scope"]).isEqualTo(JsonString("openid email profile"))
        val jwt = OidcHarness.readJwt(tokens.idToken!!, key)
        assertThat(jwt.signatureValid).isTrue()
        assertThat(jwt.claims.fields.keys)
            .containsExactly("iss", "sub", "aud", "iat", "exp", "auth_time", "nonce", "email", "email_verified", "given_name", "family_name", "role")
        assertThat(listOf(jwt.claims["given_name"], jwt.claims["family_name"])).containsExactly(JsonString("Zoë \"Zo\""), JsonString("O'Brien\\Smith"))
        val info = harness.userinfo(tokens.access).json() as JsonObject
        assertThat(info.fields.keys).containsExactly("sub", "email", "email_verified", "given_name", "family_name", "role")
        assertThat(listOf(info["given_name"], info["family_name"])).containsExactly(JsonString("Zoë \"Zo\""), JsonString("O'Brien\\Smith"))
        // profile without email gives the names alone.
        val namesOnly = harness.issue(who, OTHER, "openid profile")
        assertThat(claimsOf(namesOnly).fields.keys).containsExactly("iss", "sub", "aud", "iat", "exp", "auth_time", "nonce", "given_name", "family_name", "role")
        assertThat(harness.userinfo(namesOnly.access).text).isEqualTo("""{"sub":"${who.id}","given_name":"Zoë \"Zo\"","family_name":"O'Brien\\Smith","role":"premium"}""")
    }

    @Test
    fun `without the profile scope, or while the account lacks either name, no name claim is sent`() {
        val who = harness.signedIn("member")
        val plain = listOf("iss", "sub", "aud", "iat", "exp", "auth_time", "nonce", "email", "email_verified", "role")
        val plainInfo = """{"sub":"${who.id}","email":"${who.email}","email_verified":true,"role":"member"}"""
        setNames(who, "Ada", "Lovelace")
        val noProfile = harness.issue(who)
        assertThat(claimsOf(noProfile).fields.keys).containsExactlyElementsOf(plain)
        assertThat(harness.userinfo(noProfile.access).text).isEqualTo(plainInfo)
        for ((first, last) in listOf(null to null, "Ada" to null, null to "Lovelace")) {
            setNames(who, first, last)
            val tokens = harness.issue(who, scope = "openid email profile")
            assertThat(claimsOf(tokens).fields.keys).`as`("$first $last").containsExactlyElementsOf(plain)
            assertThat(harness.userinfo(tokens.access).text).`as`("$first $last").isEqualTo(plainInfo)
        }
    }

    @Test
    fun `the names are read afresh at the code exchange and at each userinfo call, and a refresh keeps the profile scope`() {
        val who = harness.signedIn()
        setNames(who, "Ada", "Lovelace")
        val started = harness.code(who, scope = "openid email profile")
        setNames(who, "Augusta", "King")
        val tokens = harness.tokensOf(harness.exchange(started))
        assertThat(listOf(claimsOf(tokens)["given_name"], claimsOf(tokens)["family_name"])).containsExactly(JsonString("Augusta"), JsonString("King"))
        setNames(who, "Ada", "Byron")
        assertThat(harness.userinfo(tokens.access).text).contains(""""given_name":"Ada","family_name":"Byron",""")
        setNames(who, "Ada", null)
        assertThat(harness.userinfo(tokens.access).text).doesNotContain("given_name").doesNotContain("family_name")
        setNames(who, "Ada", "Lovelace")
        assertRefused(harness.refresh(tokens.refresh, scope = "openid email"), 400, "invalid_scope")
        val next = harness.tokensOf(harness.refresh(tokens.refresh, scope = "profile email openid"))
        assertThat(next.body["scope"]).isEqualTo(JsonString("openid email profile"))
        assertThat(next.idToken).isNull()
        assertThat(harness.userinfo(next.access).text).contains(""""given_name":"Ada","family_name":"Lovelace",""")
    }

    @Test
    fun `a name read that fails answers 503 with the profile scope alone and changes nothing, so the code works afterwards`() {
        val who = harness.signedIn()
        setNames(who, "Ada", "Lovelace")
        val withProfile = harness.code(who, scope = "openid email profile")
        val withoutProfile = harness.code(who)
        val live = harness.issue(who, scope = "openid email profile")
        val plain = harness.issue(who)
        withColumnRenamed("user", "firstName") {
            assertRefused(harness.exchange(withProfile), 503, OidcKit.UNAVAILABLE)
            assertRefused(harness.userinfo(live.access), 503, OidcKit.UNAVAILABLE)
            // Without it the names are never read.
            assertThat(harness.exchange(withoutProfile).status).isEqualTo(200)
            assertThat(harness.userinfo(plain.access).status).isEqualTo(200)
        }
        assertThat(claimsOf(harness.tokensOf(harness.exchange(withProfile)))["given_name"]).isEqualTo(JsonString("Ada"))
        assertThat(harness.userinfo(live.access).text).contains(""""given_name":"Ada","family_name":"Lovelace",""")
    }

    @Test
    fun `the names are read only once the session check lets the account in, so a refused account gets its usual refusal`() {
        val who = harness.signedIn()
        setNames(who, "Ada", "Lovelace")
        val started = harness.code(who, scope = "openid email profile")
        val live = harness.issue(who, scope = "openid email profile")
        setRole(who, "owner")
        // A name read now would fail, and answer 503.
        withColumnRenamed("user", "firstName") {
            assertRefused(harness.exchange(started), 400, "invalid_grant")
            assertThat(harness.userinfo(live.access).status).isEqualTo(401)
        }
    }

    @Test
    fun `userinfo takes only a live access token in a Bearer header, and refuses with the Bearer challenge`() {
        val who = harness.signedIn()
        val tokens = harness.issue(who)
        val cases = mapOf(
            "none" to null,
            "Basic" to harness.basic(ARCHIVE),
            "malformed" to "Bearer ${tokens.access}x",
            "unknown" to "Bearer ${"A".repeat(43)}",
            "the refresh token" to "Bearer ${tokens.refresh}",
        )
        for ((name, authorization) in cases) {
            val answer = harness.userinfo(null, authorization = authorization)
            assertRefused(answer, 401, "invalid_token")
            assertThat(answer.header("www-authenticate")).`as`(name).isEqualTo("Bearer error=\"invalid_token\"")
        }
        assertThat(harness.client.get("/api/oauth2/userinfo?access_token=${tokens.access}").status).isEqualTo(401)
        harness.later(Duration.ofSeconds(600))
        assertThat(harness.userinfo(tokens.access).status).isEqualTo(401)
        assertThat(sink.events.filter { it.kind == EventKind.COUNTED }).hasSize(cases.size + 2).allMatch { it.code == "invalid_token" && it.status == 401 }
    }

    @Test
    fun `revoke ends its own token's family, answers an unknown one 200, and refuses another client's without changing it`() {
        val who = harness.signedIn()
        val mine = harness.issue(who)
        val theirs = harness.issue(who, OTHER)
        assertThat(harness.revoke("A".repeat(43)).status).isEqualTo(200)
        assertThat(harness.revoke("junk").status).isEqualTo(200)
        assertRefused(harness.revoke(theirs.refresh), 400, "invalid_request")
        assertRefused(harness.revoke(theirs.access), 400, "invalid_request")
        assertThat(harness.refresh(theirs.refresh, OTHER).status).isEqualTo(200)
        val revoked = harness.revoke(mine.refresh)
        assertThat(revoked.status).isEqualTo(200)
        assertThat(revoked.body).isEmpty()
        assertRefused(harness.refresh(mine.refresh), 400, "invalid_grant")
        assertThat(harness.userinfo(mine.access).status).isEqualTo(401)
        val byAccess = harness.issue(who)
        assertThat(harness.revoke(byAccess.access).status).isEqualTo(200)
        assertRefused(harness.refresh(byAccess.refresh), 400, "invalid_grant")
        assertRefused(harness.post("/api/oauth2/revoke", listOf("token_type_hint" to "refresh_token"), harness.basic(ARCHIVE)), 400, "invalid_request")
        assertRefused(harness.post("/api/oauth2/revoke", listOf("token" to mine.refresh), harness.basic(ARCHIVE, "x".repeat(43))), 401, "invalid_client")
        assertThat(sink.events.map { it.path to it.code }).contains(
            "/oauth2/revoke?client_id=archive" to "invalid_request",
            "/oauth2/revoke" to "invalid_client",
        )
    }

    @Test
    fun `a flood of bad client secrets from one address gets 429 after 10 and leaves a good client's refresh from that address working`() {
        val who = harness.signedIn()
        val tokens = harness.issue(who)
        val ip = "198.18.0.9"
        val flood = (1..30).map { harness.token(listOf("grant_type" to "refresh_token", "refresh_token" to tokens.refresh), authorization = harness.basic(ARCHIVE, "x".repeat(43)), ip = ip) }
        assertThat(flood.take(10)).allMatch { it.status == 401 }
        assertThat(flood.drop(10)).allMatch { it.status == 429 && error(it) == OidcKit.UNAVAILABLE && it.header("retry-after") != null }
        assertThat(harness.refresh(tokens.refresh, ip = ip).status).isEqualTo(200)
        assertThat(sink.events.groupingBy { it.status to it.code }.eachCount()).containsEntry(401 to "invalid_client", 10).containsEntry(429 to OidcKit.UNAVAILABLE, 20)
    }

    @Test
    fun `each client's allowance on each route is its own, and the next clock minute starts it over`() {
        val who = harness.signedIn()
        val mine = harness.issue(who)
        val theirs = harness.issue(who, OTHER)
        // One second into a clock minute.
        harness.later(Duration.ofMillis(WindowBudget.MINUTE - Math.floorMod(harness.now.toEpochMilli(), WindowBudget.MINUTE) + 1000))
        val unknown = "A".repeat(43)
        repeat(OidcKit.TOKEN_PER_CLIENT) { assertThat(harness.token(listOf("grant_type" to "none"), ARCHIVE).status).isEqualTo(400) }
        val over = harness.token(listOf("grant_type" to "none"), ARCHIVE)
        assertThat(over.status).isEqualTo(429)
        assertThat(over.header("retry-after")).isEqualTo("59")
        assertThat(sink.events.last().path).isEqualTo("/oauth2/token?client_id=archive")
        assertThat(harness.refresh(theirs.refresh, OTHER).status).isEqualTo(200)
        repeat(OidcKit.USERINFO_PER_CLIENT) { assertThat(harness.userinfo(mine.access).status).isEqualTo(200) }
        assertThat(harness.userinfo(mine.access).status).isEqualTo(429)
        assertThat(harness.userinfo(theirs.access).status).isEqualTo(200)
        repeat(OidcKit.REVOKE_PER_CLIENT) { assertThat(harness.revoke(unknown).status).isEqualTo(200) }
        assertThat(harness.revoke(unknown).status).isEqualTo(429)
        // A minute's count ends with the minute, however recent the last call.
        harness.later(Duration.ofSeconds(59))
        assertThat(harness.token(listOf("grant_type" to "none"), ARCHIVE).status).isEqualTo(400)
        assertThat(harness.userinfo(mine.access).status).isEqualTo(200)
        assertThat(harness.revoke(unknown).status).isEqualTo(200)
    }

    @Test
    fun `unknown access tokens are limited per address, and a live one from that address still answers`() {
        val who = harness.signedIn()
        val tokens = harness.issue(who)
        val ip = "198.18.0.10"
        val misses = (1..12).map { harness.userinfo("B".repeat(43), ip = ip).status }
        assertThat(misses.take(10)).containsOnly(401)
        assertThat(misses.drop(10)).containsOnly(429)
        assertThat(harness.userinfo(tokens.access, ip = ip).status).isEqualTo(200)
    }

    @Test
    fun `the Host check refuses in OAuth's shape and is a counted row, and form refusals come from the pipeline`() {
        val form = "grant_type=refresh_token&refresh_token=${"A".repeat(43)}".toByteArray()
        val wrongHost = harness.app.raw().request(
            "POST",
            "/api/oauth2/token",
            listOf("Host: evil.example", "Content-Type: application/x-www-form-urlencoded", "Authorization: ${harness.basic(ARCHIVE)}"),
            form,
        )
        assertThat(wrongHost.status).isEqualTo(400)
        assertThat(wrongHost.text).isEqualTo("""{"error":"invalid_request","error_description":"Request host is not allowed."}""")
        assertThat(sink.events.single().let { listOf(it.path, it.status, it.code, it.kind) }).containsExactly("/oauth2/token", 400, "invalid_request", EventKind.COUNTED)
        val json = harness.client.send("POST", "/api/oauth2/token", "{}".toByteArray(), mapOf("Content-Type" to "application/json", "Authorization" to harness.basic(ARCHIVE)))
        assertRefused(json, 415, "invalid_request")
        val twice = harness.client.send(
            "POST",
            "/api/oauth2/revoke",
            "token=a&token=b".toByteArray(),
            mapOf("Content-Type" to "application/x-www-form-urlencoded", "Authorization" to harness.basic(ARCHIVE)),
        )
        assertRefused(twice, 400, "invalid_request")
        assertThat(sink.events).hasSize(1)
    }

    @Test
    fun `a database failure answers 503 temporarily_unavailable, and the code is still there afterwards`() {
        val who = harness.signedIn()
        val started = harness.code(who)
        harness.app.database.failing = true
        try {
            val answer = harness.exchange(started)
            assertRefused(answer, 503, OidcKit.UNAVAILABLE)
            assertThat(answer.header("pragma")).isEqualTo("no-cache")
            assertRefused(harness.userinfo("A".repeat(43)), 503, OidcKit.UNAVAILABLE)
        } finally {
            harness.app.database.reset()
        }
        assertThat(harness.exchange(started).status).isEqualTo(200)
    }

    @Test
    fun `a session check that fails mid-grant answers 503 and changes nothing, so the code, the refresh token and userinfo work afterwards`() {
        val who = harness.signedIn()
        val started = harness.code(who)
        val tokens = harness.issue(who)
        // The session check alone fails: the code, the token and the family are read and locked as usual.
        withColumnRenamed("session", "createdAt") {
            assertRefused(harness.exchange(started), 503, OidcKit.UNAVAILABLE)
            assertRefused(harness.refresh(tokens.refresh), 503, OidcKit.UNAVAILABLE)
            assertRefused(harness.userinfo(tokens.access), 503, OidcKit.UNAVAILABLE)
        }
        assertThat(harness.exchange(started).status).isEqualTo(200)
        assertThat(harness.refresh(tokens.refresh).status).isEqualTo(200)
        assertThat(harness.userinfo(tokens.access).status).isEqualTo(200)
    }

    @Test
    fun `a userinfo failure once the access token has named its client is logged with that client`() {
        val who = harness.signedIn()
        setNames(who, "Ada", "Lovelace")
        val live = harness.issue(who, scope = "openid email profile")
        sink.events.clear()
        // The client's limit, the session check and the names, each failing alone.
        val reads = listOf("rateLimit" to "count", "session" to "createdAt", "user" to "firstName")
        for ((table, column) in reads) {
            withColumnRenamed(table, column) { assertRefused(harness.userinfo(live.access), 503, OidcKit.UNAVAILABLE) }
        }
        assertThat(sink.events.map { it.path to it.status }).hasSize(reads.size).containsOnly("/oauth2/userinfo?client_id=archive" to 503)
        assertThat(harness.userinfo(live.access).status).isEqualTo(200)
    }
}
