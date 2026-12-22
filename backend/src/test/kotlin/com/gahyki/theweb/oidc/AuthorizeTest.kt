package com.gahyki.theweb.oidc

import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.events.EventKind
import com.gahyki.theweb.http.FormCodec
import com.gahyki.theweb.oidc.OidcHarness.Companion.ARCHIVE
import com.gahyki.theweb.oidc.OidcHarness.Companion.OTHER
import com.gahyki.theweb.oidc.OidcHarness.Companion.redirectOf
import com.gahyki.theweb.support.RecordingAuthEventSink
import com.gahyki.theweb.support.TestDatabase
import com.gahyki.theweb.support.TestEnv
import com.gahyki.theweb.support.WithRecordingSink
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestInstance
import java.time.Duration

@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class AuthorizeTest {
    private val database = TestDatabase.fresh()
    private val harness = OidcHarness(database, WithRecordingSink::class.java)
    private val sink: RecordingAuthEventSink = harness.app.bean()

    @AfterAll
    fun stop() {
        harness.close()
        database.close()
    }

    @BeforeEach
    fun nextMinute() {
        // Each test starts in fresh limit windows.
        harness.later(Duration.ofSeconds(61))
        sink.events.clear()
    }

    private fun codes(sessionId: String) = harness.count("""select count(*) from "oidcCode" where "sessionId" = ?""", sessionId)

    private fun replace(params: List<Pair<String, String>>, name: String, value: String?) =
        params.filter { it.first != name } + listOfNotNull(value?.let { name to it })

    @Test
    fun `a signed-in account gets a code at its client's exact redirect, with state and iss, and one own log row`() {
        val who = harness.signedIn("premium")
        val pkce = harness.pkce()
        val params = harness.params(ARCHIVE, pkce, scope = "openid email profile", state = "st-1", nonce = "n-1") + ("ui_locales" to "en")
        val answer = harness.authorize(params, who.cookie, ip = "203.0.113.7")
        assertThat(answer.status).isEqualTo(302)
        assertThat(answer.body).isEmpty()
        assertThat(answer.header("cache-control")).isEqualTo("no-store")
        val location = answer.header("location")!!
        assertThat(location).startsWith(redirectOf(ARCHIVE) + "?code=")
        val back = harness.redirected(answer)
        assertThat(back.keys).containsExactly("code", "state", "iss")
        assertThat(back["state"]).isEqualTo("st-1")
        assertThat(back["iss"]).isEqualTo(harness.issuer)
        assertThat(back["code"]).matches(OidcRows.TOKEN.pattern)
        val row = database.jdbc.sql(
            """select "clientId", "redirectUri", "scope", "nonce", "codeChallenge", "userId", "codeHash" from "oidcCode" where "sessionId" = ?""",
        ).param(who.sessionId).query { r, _ -> (1..7).map { r.getString(it) } }.single()
        assertThat(row).containsExactly(ARCHIVE, redirectOf(ARCHIVE), "openid email profile", "n-1", pkce.challenge, who.id, OidcRows.hash(OidcRows.CODE, back["code"]!!))
        val event = sink.events.single()
        assertThat(event.path).isEqualTo("/oauth2/authorize?client_id=archive")
        assertThat(listOf(event.status, event.code, event.account, event.ip, event.userAgent, event.kind))
            .containsExactly(302, null, Role.PREMIUM, "203.0.113.7", OidcHarness.USER_AGENT, EventKind.OWN)
    }

    @Test
    fun `the code's scope is openid, then email and profile when asked for, in that order, and any other scope is dropped`() {
        val who = harness.signedIn()
        val cases = mapOf(
            "openid" to "openid",
            "openid email" to "openid email",
            "openid profile" to "openid profile",
            "profile email openid" to "openid email profile",
            "openid offline_access profile phone" to "openid profile",
            "address email openid profile email" to "openid email profile",
        )
        for ((asked, granted) in cases) {
            val back = harness.redirected(harness.authorize(harness.params(scope = asked), who.cookie))
            val stored = database.jdbc.sql("""select "scope" from "oidcCode" where "codeHash" = ?""")
                .param(OidcRows.hash(OidcRows.CODE, back.getValue("code"))).query(String::class.java).single()
            assertThat(stored).`as`(asked).isEqualTo(granted)
        }
    }

    @Test
    fun `a redirect URI that holds a query keeps it, and the answer joins with an ampersand`() {
        val who = harness.signedIn("member")
        val answer = harness.authorize(harness.params(OTHER, state = "s"), who.cookie)
        assertThat(answer.header("location")).startsWith("https://rp.example/other/callback?app=other&code=")
        assertThat(harness.redirected(answer, OTHER).keys).containsExactly("code", "state", "iss")
    }

    @Test
    fun `response_mode=query, the one mode there is, still gives a code`() {
        val who = harness.signedIn()
        val answer = harness.authorize(harness.params() + ("response_mode" to "query"), who.cookie)
        assertThat(answer.status).isEqualTo(302)
        assertThat(harness.redirected(answer).keys).containsExactly("code", "state", "iss")
        assertThat(codes(who.sessionId)).isEqualTo(1)
    }

    @Test
    fun `an unknown client, a redirect that isn't exactly the client's, or a query that can't be read is a fixed 400 page and never a redirect`() {
        val who = harness.signedIn()
        val good = harness.params()
        val cases = mapOf(
            "no client_id" to FormCodec.encode(replace(good, "client_id", null)),
            "unknown client" to FormCodec.encode(replace(good, "client_id", "nope")),
            "no redirect_uri" to FormCodec.encode(replace(good, "redirect_uri", null)),
            "trailing slash" to FormCodec.encode(replace(good, "redirect_uri", redirectOf(ARCHIVE) + "/")),
            "upper case" to FormCodec.encode(replace(good, "redirect_uri", redirectOf(ARCHIVE).replace("rp.example", "RP.example"))),
            "another client's redirect" to FormCodec.encode(replace(good, "redirect_uri", redirectOf(OTHER))),
            "with a fragment" to FormCodec.encode(replace(good, "redirect_uri", redirectOf(ARCHIVE) + "#x")),
            "a repeated parameter" to FormCodec.encode(good + ("state" to "again")),
            "a repeated client_id" to FormCodec.encode(good + ("client_id" to ARCHIVE)),
            "a bad escape" to FormCodec.encode(good) + "&x=%zz",
            "over 4096 characters" to FormCodec.encode(good + ("pad" to "a".repeat(4096))),
        )
        for ((name, query) in cases) {
            val answer = harness.authorizeRaw(query, who.cookie)
            assertThat(answer.status).`as`(name).isEqualTo(400)
            assertThat(answer.header("location")).`as`(name).isNull()
            assertThat(answer.header("content-type")).`as`(name).startsWith("text/plain")
            assertThat(answer.text).`as`(name).isEqualTo("This sign-in request isn't valid.")
        }
        assertThat(codes(who.sessionId)).isZero()
        assertThat(sink.events).isEmpty()
    }

    @Test
    fun `every other error goes back to the redirect with error, the state when it is valid, and iss, and makes no code`() {
        val who = harness.signedIn()
        val good = harness.params(state = "keep-me")
        val cases = listOf(
            Triple("no response_type", replace(good, "response_type", null), "invalid_request"),
            Triple("response_type token", replace(good, "response_type", "token"), "unsupported_response_type"),
            Triple("request", good + ("request" to "eyJ"), "request_not_supported"),
            Triple("request_uri", good + ("request_uri" to "https://rp.example/r"), "request_uri_not_supported"),
            Triple("registration", good + ("registration" to "{}"), "registration_not_supported"),
            Triple("response_mode fragment", good + ("response_mode" to "fragment"), "invalid_request"),
            Triple("no scope", replace(good, "scope", null), "invalid_scope"),
            Triple("no openid", replace(good, "scope", "email"), "invalid_scope"),
            Triple("a double space", replace(good, "scope", "openid  email"), "invalid_scope"),
            Triple("no nonce", replace(good, "nonce", null), "invalid_request"),
            Triple("a long nonce", replace(good, "nonce", "n".repeat(513)), "invalid_request"),
            Triple("a nonce with a space", replace(good, "nonce", "n n"), "invalid_request"),
            Triple("no code_challenge_method", replace(good, "code_challenge_method", null), "invalid_request"),
            Triple("plain", replace(good, "code_challenge_method", "plain"), "invalid_request"),
            Triple("no code_challenge", replace(good, "code_challenge", null), "invalid_request"),
            Triple("a short code_challenge", replace(good, "code_challenge", "a".repeat(42)), "invalid_request"),
            Triple("max_age", good + ("max_age" to "0"), "invalid_request"),
            Triple("prompt login", good + ("prompt" to "login"), "login_required"),
            Triple("prompt consent", good + ("prompt" to "consent"), "consent_required"),
            Triple("prompt select_account", good + ("prompt" to "select_account"), "account_selection_required"),
            Triple("none with another", good + ("prompt" to "none login"), "invalid_request"),
            Triple("an unknown prompt", good + ("prompt" to "create"), "invalid_request"),
        )
        for ((name, params, error) in cases) {
            val answer = harness.authorize(params, who.cookie)
            assertThat(answer.status).`as`(name).isEqualTo(302)
            assertThat(harness.redirected(answer)).`as`(name).containsExactly(entry("error", error), entry("state", "keep-me"), entry("iss", harness.issuer))
        }
        for (state in listOf(null, "", "s s", "s".repeat(513))) {
            val answer = harness.authorize(replace(replace(good, "state", state), "response_type", "token"), who.cookie)
            assertThat(harness.redirected(answer)).`as`(state.toString())
                .containsExactly(entry("error", "unsupported_response_type"), entry("iss", harness.issuer))
            val noState = harness.authorize(replace(good, "state", state), who.cookie)
            assertThat(harness.redirected(noState)).`as`(state.toString()).containsExactly(entry("error", "invalid_request"), entry("iss", harness.issuer))
        }
        assertThat(codes(who.sessionId)).isZero()
        assertThat(sink.events).isEmpty()
    }

    @Test
    fun `signed out, the browser goes to the sign-in page with the checked request alone, and coming back signed in gives a code`() {
        harness.app.database.reset()
        val pkce = harness.pkce()
        val params = listOf("ui_locales" to "en") + harness.params(ARCHIVE, pkce, scope = "email phone profile openid", state = "a/b&c", nonce = "n=1") + ("login_hint" to "x")
        val answer = harness.authorize(params)
        assertThat(answer.status).isEqualTo(302)
        val expected = "response_type=code&client_id=archive&redirect_uri=https%3A%2F%2Frp.example%2Farchive%2Fcallback&scope=openid%20email%20profile" +
            "&state=a%2Fb%26c&nonce=n%3D1&code_challenge=${pkce.challenge}&code_challenge_method=S256"
        assertThat(answer.header("location")).isEqualTo("/sign-in#continue=$expected")
        assertThat(expected).matches("[A-Za-z0-9._~%&=-]{1,6144}")
        // No validly signed session cookie means nothing to look up.
        assertThat(harness.app.database.connections).isZero()

        val who = harness.signedIn()
        val back = harness.redirected(harness.authorizeQuery(expected, who.cookie))
        assertThat(back.keys).containsExactly("code", "state", "iss")
        assertThat(back["state"]).isEqualTo("a/b&c")
        assertThat(database.jdbc.sql("""select "nonce" from "oidcCode" where "sessionId" = ?""").param(who.sessionId).query(String::class.java).single()).isEqualTo("n=1")
    }

    @Test
    fun `a forged, ended or half-finished session counts as signed out, and with prompt=none that is login_required`() {
        val half = harness.signedIn(twoFactorVerified = false)
        val ending = harness.signedIn(lifetime = Duration.ofSeconds(30))
        harness.later(Duration.ofSeconds(31))
        val forged = harness.fixtures.cookie("better-auth.session_token", "x".repeat(32), com.gahyki.theweb.crypto.CookieSigner("another-secret-0123456789abcdefABCDEF"))
        for (cookie in listOf(null, forged, half.cookie, ending.cookie)) {
            val params = harness.params(state = "s1")
            val detour = harness.authorize(params, cookie)
            assertThat(detour.header("location")).`as`(cookie.toString()).startsWith("/sign-in#continue=response_type=code&client_id=archive&")
            val none = harness.authorize(params + ("prompt" to "none"), cookie)
            assertThat(harness.redirected(none)).containsExactly(entry("error", "login_required"), entry("state", "s1"), entry("iss", harness.issuer))
        }
        val signedIn = harness.signedIn()
        assertThat(harness.redirected(harness.authorize(harness.params() + ("prompt" to "none"), signedIn.cookie))).containsKey("code")
        assertThat(sink.events.map { it.kind }).containsExactly(EventKind.OWN)
    }

    @Test
    fun `an account the role rule refuses gets access_denied, with no code`() {
        val impostor = harness.signedIn(Role.OWNER.wire)
        val answer = harness.authorize(harness.params(state = "s"), impostor.cookie)
        assertThat(harness.redirected(answer)).containsExactly(entry("error", "access_denied"), entry("state", "s"), entry("iss", harness.issuer))
        assertThat(codes(impostor.sessionId)).isZero()
        // There is one owner account at most.
        database.jdbc.sql("""update "user" set "role" = 'member' where "id" = ?""").param(impostor.id).update()
        val owner = harness.signedIn(Role.OWNER.wire, email = TestEnv.OWNER_EMAIL)
        assertThat(harness.redirected(harness.authorize(harness.params(), owner.cookie))).containsKey("code")
        assertThat(sink.events.single().account).isEqualTo(Role.OWNER)
    }

    @Test
    fun `HEAD is 404 and makes no code`() {
        val who = harness.signedIn()
        val head = harness.authorize(harness.params(), who.cookie, method = "HEAD")
        assertThat(head.status).isEqualTo(404)
        assertThat(codes(who.sessionId)).isZero()
    }

    @Test
    fun `a browser gets at most 10 codes in 10 s, then temporarily_unavailable, and more once the window is over`() {
        val who = harness.signedIn()
        val ip = "203.0.113.50"
        repeat(10) { assertThat(harness.redirected(harness.authorize(harness.params(), who.cookie, ip))).`as`("code $it").containsKey("code") }
        val refused = harness.authorize(harness.params(state = "s"), who.cookie, ip)
        assertThat(harness.redirected(refused)).containsExactly(entry("error", OidcKit.UNAVAILABLE), entry("state", "s"), entry("iss", harness.issuer))
        assertThat(harness.redirected(harness.authorize(harness.params(), who.cookie))).`as`("another address").containsKey("code")
        harness.later(Duration.ofSeconds(10))
        assertThat(harness.redirected(harness.authorize(harness.params(), who.cookie, ip))).containsKey("code")
        assertThat(codes(who.sessionId)).isEqualTo(12)
        assertThat(sink.events).hasSize(12).allMatch { it.kind == EventKind.OWN && it.status == 302 }
    }

    @Test
    fun `while the database is down a signed-in browser goes back with temporarily_unavailable`() {
        val who = harness.signedIn()
        harness.app.database.failing = true
        try {
            val answer = harness.authorize(harness.params(state = "s"), who.cookie)
            assertThat(harness.redirected(answer)).containsExactly(entry("error", OidcKit.UNAVAILABLE), entry("state", "s"), entry("iss", harness.issuer))
        } finally {
            harness.app.database.reset()
        }
    }

    private fun entry(key: String, value: String) = org.assertj.core.api.Assertions.entry(key, value)
}
