package com.gahyki.theweb.oidc

import com.gahyki.theweb.json.JsonObject
import com.gahyki.theweb.json.JsonString
import com.gahyki.theweb.json.StrictJson
import com.gahyki.theweb.json.obj
import com.gahyki.theweb.support.TestKeys
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Test
import java.math.BigInteger
import java.security.KeyFactory
import java.security.Signature
import java.security.spec.RSAPublicKeySpec
import java.time.Instant
import java.util.Base64

class JwsTest {
    private val key = TestKeys.signing
    private val claims = obj(
        "iss" to "https://app.example/api/oauth2",
        "sub" to "user-1",
        "aud" to "archive",
        "iat" to 1_800_000_000L,
        "exp" to 1_800_000_300L,
        "nonce" to "n-0S6_WzA2Mj",
        "email_verified" to true,
    )

    private fun decode(part: String) = Base64.getUrlDecoder().decode(part).toString(Charsets.UTF_8)

    @Test
    fun `a compact JWS whose header is exactly RS256, the kid and JWT, with the claims in order`() {
        val parts = Jws.sign(key, claims).split('.')
        assertThat(parts).hasSize(3)
        assertThat(parts).allMatch { it.matches(Regex("[A-Za-z0-9_-]+")) }
        assertThat(decode(parts[0])).isEqualTo("""{"alg":"RS256","kid":"${key.kid}","typ":"JWT"}""")
        assertThat(decode(parts[1])).isEqualTo(
            """{"iss":"https://app.example/api/oauth2","sub":"user-1","aud":"archive","iat":1800000000,"exp":1800000300,"nonce":"n-0S6_WzA2Mj","email_verified":true}""",
        )
    }

    @Test
    fun `the signature verifies with the JDK against the JWKS key, and fails for any other content`() {
        val token = Jws.sign(key, claims)
        val (header, payload, signature) = token.split('.')
        val jwk = key.jwk
        val publicKey = KeyFactory.getInstance("RSA").generatePublic(
            RSAPublicKeySpec(BigInteger(1, Base64.getUrlDecoder().decode(jwk["n"])), BigInteger(1, Base64.getUrlDecoder().decode(jwk["e"]))),
        )
        fun verifies(input: String, sig: String) = Signature.getInstance("SHA256withRSA").run {
            initVerify(publicKey)
            update(input.toByteArray(Charsets.US_ASCII))
            verify(Base64.getUrlDecoder().decode(sig))
        }
        assertThat(verifies("$header.$payload", signature)).isTrue()
        val other = Base64.getUrlEncoder().withoutPadding().encodeToString(decode(payload).replace("user-1", "user-2").toByteArray())
        assertThat(verifies("$header.$other", signature)).isFalse()
        assertThat((StrictJson.parse(decode(header)) as JsonObject)["kid"]).isEqualTo(JsonString(jwk["kid"]!!))
    }

    @Test
    fun `times must be epoch seconds, never an Instant, which the writer would make text`() {
        assertThatThrownBy { Jws.sign(key, obj("iat" to Instant.EPOCH)) }.isInstanceOf(IllegalArgumentException::class.java)
    }
}
