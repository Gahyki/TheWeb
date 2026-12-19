package com.gahyki.theweb.oidc

import com.gahyki.theweb.config.OidcClient
import com.gahyki.theweb.http.FormCodec
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import java.util.Base64

class OidcPartsTest {
    private fun basic(text: String) = "Basic " + Base64.getEncoder().encodeToString(text.toByteArray(Charsets.UTF_8))

    @Test
    fun `the continue value is the checked request alone, in a fixed order, with only unreserved characters left as they are`() {
        val client = OidcClient("archive", listOf("https://rp.example/cb?x=1"), emptyList())
        val request = AuthorizeRequest(client, "https://rp.example/cb?x=1", "openid email", "s/t&a=te~d", "n+o n", "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
        val canonical = request.canonical()
        assertThat(canonical).isEqualTo(
            "response_type=code&client_id=archive&redirect_uri=https%3A%2F%2Frp.example%2Fcb%3Fx%3D1&scope=openid%20email" +
                "&state=s%2Ft%26a%3Dte~d&nonce=n%2Bo%20n&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256",
        )
        // The sign-in page takes nothing else.
        assertThat(canonical).matches("[A-Za-z0-9._~%&=-]{1,6144}")
        val decoded = (FormCodec.decode(canonical) as FormCodec.Result.Ok).fields
        assertThat(decoded).containsEntry("state", "s/t&a=te~d").containsEntry("nonce", "n+o n").containsEntry("redirect_uri", "https://rp.example/cb?x=1")
        assertThat(request.toString()).doesNotContain("s/t").doesNotContain("n+o")
    }

    @Test
    fun `the longest checked request still fits the sign-in page's cap`() {
        val client = OidcClient("a".repeat(32), emptyList(), emptyList())
        val worst = "%".repeat(512)
        val request = AuthorizeRequest(client, "https://" + "%".repeat(504), "openid email", worst, worst, "a".repeat(128))
        assertThat(request.canonical().length).isLessThanOrEqualTo(AuthorizeRoute.MAX_CONTINUE)
    }

    @Test
    fun `client_secret_basic takes the id and secret form-url-decoded, any case of Basic, and refuses anything else`() {
        assertThat(OidcKit.basicCredentials(basic("archive:abc_DEF-123"))).isEqualTo("archive" to "abc_DEF-123")
        assertThat(OidcKit.basicCredentials(basic("%61rchive:a%2Bb+c"))).isEqualTo("archive" to "a+b c")
        assertThat(OidcKit.basicCredentials("basic " + Base64.getEncoder().encodeToString("archive:s:t".toByteArray()))).isEqualTo("archive" to "s:t")
        for (bad in listOf(null, "", "Basic", "Basic !!!", basic("no-colon"), basic("archive:%zz"), basic("archive:%E9"), "Bearer abc", "Basicabc")) {
            assertThat(OidcKit.basicCredentials(bad)).`as`(bad.toString()).isNull()
        }
        assertThat(OidcKit.isBasic("BASIC x")).isTrue()
        assertThat(OidcKit.isBasic("Bearer x")).isFalse()
        assertThat(OidcKit.isBasic(null)).isFalse()
    }

    @Test
    fun `a Bearer header must carry a token of the shape the provider makes`() {
        val token = "A".repeat(43)
        assertThat(OidcKit.bearer("Bearer $token")).isEqualTo(token)
        assertThat(OidcKit.bearer("bearer $token")).isEqualTo(token)
        for (bad in listOf(null, "Bearer", "Bearer ${"A".repeat(42)}", "Bearer $token=", "Basic $token", "Bearer $token x")) {
            assertThat(OidcKit.bearer(bad)).`as`(bad.toString()).isNull()
        }
    }

    @Test
    fun `S256 is RFC 7636's own example`() {
        assertThat(TokenRoutes.s256("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).isEqualTo("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
        assertThat(TokenRoutes.VERIFIER.matches("a".repeat(43))).isTrue()
        assertThat(TokenRoutes.VERIFIER.matches("a".repeat(42))).isFalse()
        assertThat(TokenRoutes.VERIFIER.matches("a".repeat(129))).isFalse()
        assertThat(TokenRoutes.VERIFIER.matches("a".repeat(42) + "+")).isFalse()
    }

    @Test
    fun `scopes are tokens one space apart, and state and nonce are 1 to 512 visible characters`() {
        assertThat(Scopes.parse("openid email")).containsExactly("openid", "email")
        for (bad in listOf("", " openid", "openid ", "openid  email", "openid\temail", "openid \"x\"")) assertThat(Scopes.parse(bad)).`as`(bad).isNull()
        assertThat(Scopes.hasEmail("openid email")).isTrue()
        assertThat(Scopes.hasEmail("openid emails")).isFalse()
        assertThat(AuthorizeRoute.isShortVisible("~".repeat(512))).isTrue()
        for (bad in listOf("", "a".repeat(513), "a b", "é")) assertThat(AuthorizeRoute.isShortVisible(bad)).`as`(bad).isFalse()
    }

    @Test
    fun `the sign-in log names the route without api and the client once known`() {
        assertThat(OidcKit.logPath(OidcPaths.TOKEN, null)).isEqualTo("/oauth2/token")
        assertThat(OidcKit.logPath(OidcPaths.AUTHORIZE, "archive")).isEqualTo("/oauth2/authorize?client_id=archive")
    }
}
