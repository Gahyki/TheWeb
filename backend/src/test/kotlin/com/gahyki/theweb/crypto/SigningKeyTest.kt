package com.gahyki.theweb.crypto

import com.gahyki.theweb.support.TestKeys
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Test
import java.math.BigInteger
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.interfaces.RSAPrivateCrtKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.RSAKeyGenParameterSpec
import java.security.spec.RSAPrivateCrtKeySpec
import java.security.spec.RSAPrivateKeySpec
import java.security.spec.RSAPublicKeySpec
import java.util.Base64

class SigningKeyTest {
    private val key = TestKeys.signing

    private fun refusal(pem: String): String = try {
        SigningKey.parsePem(pem)
        error("accepted")
    } catch (error: KeyRefused) {
        error.message!!
    }

    private fun rsa(bits: Int, exponent: BigInteger = RSAKeyGenParameterSpec.F4): RSAPrivateCrtKey =
        KeyPairGenerator.getInstance("RSA").apply { initialize(RSAKeyGenParameterSpec(bits, exponent)) }.generateKeyPair().private as RSAPrivateCrtKey

    @Test
    fun `a PKCS#8 PEM reads back to the same key, with literal backslash-n or CRLF line breaks too`() {
        val pem = key.pem()
        assertThat(pem).startsWith("-----BEGIN PRIVATE KEY-----\n").endsWith("\n-----END PRIVATE KEY-----\n")
        assertThat(pem.lines().filter { !it.startsWith("-----") && it.isNotEmpty() }.dropLast(1)).allMatch { it.length == 64 }
        for (text in listOf(pem, pem.replace("\n", "\\n"), pem.replace("\n", "\r\n"), "  $pem\n\n", pem.trimEnd())) {
            val read = SigningKey.parsePem(text)
            assertThat(listOf(read.kid, read.n, read.e)).isEqualTo(listOf(key.kid, key.n, key.e))
        }
        assertThat(key.toString()).isEqualTo("SigningKey(kid=${key.kid})")
    }

    @Test
    fun `the JWK is RSA for RS256 signing, n has no leading zero, and kid is the RFC 7638 thumbprint`() {
        assertThat(key.jwk.keys).containsExactly("kty", "use", "alg", "kid", "n", "e")
        assertThat(key.jwk).containsEntry("kty", "RSA").containsEntry("use", "sig").containsEntry("alg", "RS256").containsEntry("e", "AQAB").containsEntry("kid", key.kid)
        val n = Base64.getUrlDecoder().decode(key.n)
        assertThat(n).hasSize(256)
        assertThat(n[0].toInt() and 0xff).isGreaterThanOrEqualTo(0x80)
        assertThat(key.n).doesNotContain("=").doesNotContain("+").doesNotContain("/")
        assertThat(BigInteger(1, n)).isEqualTo(key.publicKey.modulus)
        assertThat(key.kid).isEqualTo(SigningKey.thumbprint(key.n, key.e))
        // RFC 7638 section 3.1's example key and thumbprint.
        val example = "0vx7agoebGcQSuuPiLJXZptN9nndrQmbXEps2aiAFbWhM78LhWx4cbbfAAtVT86zwu1RK7aPFFxuhDR1L6tSoc_BJECPebWKRXjBZCiFV4n3oknjhMstn64tZ_2W-5JsGY4Hc5n9yBXArwl93lqt7_RN5w6Cf0h4QyQ5v-65YGjQR0_FDW2QvzqY368QQMicAtaSqzs8KJZgnYb9c7d0zgdAZHzu6qMQvRL5hajrn1n91CbOpbISD08qNLyrdkt-bFTWhAI4vMQFh6WeZu0fM4lFd2NcRwr3XPksINHaQ-G_xBniIqbw0Ls1jF44-csFCur-kEgU8awapJzKnqDKgw"
        assertThat(SigningKey.thumbprint(example, "AQAB")).isEqualTo("NzbLsXh8uDCcd-6MNwXF4W_7noWXFZAfHkxZsRGC9Xs")
    }

    @Test
    fun `signatures verify with the JDK against the public key the JWK describes`() {
        val data = "header.claims".toByteArray()
        val signature = key.sign(data)
        val fromJwk = KeyFactory.getInstance("RSA").generatePublic(
            RSAPublicKeySpec(BigInteger(1, Base64.getUrlDecoder().decode(key.n)), BigInteger(1, Base64.getUrlDecoder().decode(key.e))),
        )
        val verifier = Signature.getInstance("SHA256withRSA").apply {
            initVerify(fromJwk)
            update(data)
        }
        assertThat(verifier.verify(signature)).isTrue()
        assertThat(key.verify("header.claimz".toByteArray(), signature)).isFalse()
    }

    @Test
    fun `refuses other formats, other key types, small keys, other exponents and keys whose values don't fit, never quoting the key`() {
        val format = "must be an RSA private key in PKCS#8 PEM (-----BEGIN PRIVATE KEY-----)."
        val body = key.pem().lines().filter { !it.startsWith("-----") }.joinToString("")
        val ec = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair().private
        val small = rsa(1024)
        val three = rsa(2048, BigInteger.valueOf(3))
        val noCrt = KeyFactory.getInstance("RSA").generatePrivate(RSAPrivateKeySpec(key.publicKey.modulus, small.privateExponent))
        val good = rsa(2048)
        val mixed = KeyFactory.getInstance("RSA").generatePrivate(
            RSAPrivateCrtKeySpec(good.modulus, good.publicExponent, good.privateExponent, good.primeP, good.primeQ, good.primeExponentP, good.primeExponentQ, good.crtCoefficient.add(BigInteger.ONE)),
        )
        val cases = listOf(
            "" to format,
            "not a key" to format,
            body to format,
            "-----BEGIN PRIVATE KEY-----\n-----END PRIVATE KEY-----" to format,
            "-----BEGIN PRIVATE KEY-----\n${body.take(200)}\n-----END PRIVATE KEY-----" to format,
            "-----BEGIN PRIVATE KEY-----\n${body.replaceFirst('A', '*')}\n-----END PRIVATE KEY-----" to format,
            "-----BEGIN RSA PRIVATE KEY-----\n$body\n-----END RSA PRIVATE KEY-----" to "must be PKCS#8 (-----BEGIN PRIVATE KEY-----), not PKCS#1; convert it with openssl pkcs8 -topk8 -nocrypt.",
            TestKeys.pem(ec.encoded) to format,
            TestKeys.pem(small.encoded) to "must be an RSA key of at least 2048 bits.",
            TestKeys.pem(three.encoded) to "must use the public exponent 65537.",
            TestKeys.pem(noCrt.encoded) to "must hold the RSA CRT values, as openssl and oidc:key write it.",
            TestKeys.pem(mixed.encoded) to "doesn't verify its own signature; its values don't fit together.",
        )
        for ((pem, reason) in cases) {
            val refused = refusal(pem)
            assertThat(refused).`as`(pem.take(40)).isEqualTo(reason)
            val base64 = pem.lines().filter { !it.startsWith("-----") }.joinToString("")
            for (piece in base64.chunked(16).filter { it.length == 16 }) assertThat(refused).doesNotContain(piece)
        }
    }
}
