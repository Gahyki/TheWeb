package com.gahyki.theweb.crypto

import java.math.BigInteger
import java.security.GeneralSecurityException
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.Signature
import java.security.interfaces.RSAPrivateCrtKey
import java.security.interfaces.RSAPublicKey
import java.security.spec.PKCS8EncodedKeySpec
import java.security.spec.RSAKeyGenParameterSpec
import java.security.spec.RSAPublicKeySpec
import java.util.Base64

/** Why a key was refused, as a sentence's end after the setting's name; never any of the key. */
class KeyRefused(message: String) : RuntimeException(message)

/** The ID token key: RSA with its CRT values, at least 2048 bits, exponent 65537, signing SHA256withRSA (RS256). */
class SigningKey private constructor(private val key: RSAPrivateCrtKey) {
    val publicKey: RSAPublicKey = KeyFactory.getInstance("RSA").generatePublic(RSAPublicKeySpec(key.modulus, key.publicExponent)) as RSAPublicKey

    /** The JWK's `n` and `e`: unsigned big-endian bytes with no leading zero, base64url without padding. */
    val n: String = base64Url(unsigned(key.modulus))
    val e: String = base64Url(unsigned(key.publicExponent))

    val kid: String = thumbprint(n, e)

    /** The public JWK, in the order JWKS writes it. */
    val jwk: Map<String, String> get() = linkedMapOf("kty" to "RSA", "use" to "sig", "alg" to "RS256", "kid" to kid, "n" to n, "e" to e)

    fun sign(data: ByteArray): ByteArray = Signature.getInstance(ALGORITHM).run {
        initSign(key)
        update(data)
        sign()
    }

    fun verify(data: ByteArray, signature: ByteArray): Boolean = Signature.getInstance(ALGORITHM).run {
        initVerify(publicKey)
        update(data)
        verify(signature)
    }

    /** PKCS#8 PEM, 64 characters a line, as OIDC_SIGNING_KEY takes it. */
    fun pem(): String = "$BEGIN\n${Base64.getEncoder().encodeToString(key.encoded).chunked(64).joinToString("\n")}\n$END\n"

    override fun toString(): String = "SigningKey(kid=$kid)"

    companion object {
        const val MIN_BITS = 2048
        private const val ALGORITHM = "SHA256withRSA"
        private const val BEGIN = "-----BEGIN PRIVATE KEY-----"
        private const val END = "-----END PRIVATE KEY-----"
        private const val FORMAT = "must be an RSA private key in PKCS#8 PEM ($BEGIN)."
        private val F4: BigInteger = RSAKeyGenParameterSpec.F4

        /** PEM text, with a literal `\n` taken as a line break, as environment variables often carry it. */
        fun parsePem(text: String): SigningKey {
            val pem = text.replace("\\n", "\n").replace("\r\n", "\n").trim()
            if (pem.startsWith("-----BEGIN RSA PRIVATE KEY-----")) throw KeyRefused("must be PKCS#8 ($BEGIN), not PKCS#1; convert it with openssl pkcs8 -topk8 -nocrypt.")
            if (!pem.startsWith(BEGIN) || !pem.endsWith(END)) throw KeyRefused(FORMAT)
            val body = pem.substring(BEGIN.length, pem.length - END.length).filter { it != '\n' && it != ' ' && it != '\t' }
            if (body.isEmpty() || body.any { !(it in 'A'..'Z' || it in 'a'..'z' || it in '0'..'9' || it == '+' || it == '/' || it == '=') }) throw KeyRefused(FORMAT)
            val key = try {
                KeyFactory.getInstance("RSA").generatePrivate(PKCS8EncodedKeySpec(Base64.getDecoder().decode(body)))
            } catch (_: IllegalArgumentException) {
                throw KeyRefused(FORMAT)
            } catch (_: GeneralSecurityException) {
                throw KeyRefused(FORMAT)
            }
            if (key !is RSAPrivateCrtKey) throw KeyRefused("must hold the RSA CRT values, as openssl and oidc:key write it.")
            return of(key)
        }

        /** A new RSA-2048 key. */
        fun generate(random: SecureRandom = SecureRandom()): SigningKey {
            val generator = KeyPairGenerator.getInstance("RSA")
            generator.initialize(RSAKeyGenParameterSpec(MIN_BITS, F4), random)
            return of(generator.generateKeyPair().private as RSAPrivateCrtKey)
        }

        private fun of(key: RSAPrivateCrtKey): SigningKey {
            if (key.modulus.bitLength() < MIN_BITS) throw KeyRefused("must be an RSA key of at least $MIN_BITS bits.")
            if (key.publicExponent != F4) throw KeyRefused("must use the public exponent 65537.")
            val refused = KeyRefused("doesn't verify its own signature; its values don't fit together.")
            val signing = try {
                SigningKey(key)
            } catch (_: GeneralSecurityException) {
                throw refused
            }
            val sample = "OIDC_SIGNING_KEY".toByteArray(Charsets.US_ASCII)
            val verified = try {
                signing.verify(sample, signing.sign(sample))
            } catch (_: GeneralSecurityException) {
                false
            }
            if (!verified) throw refused
            return signing
        }

        /** RFC 7638's JWK thumbprint of an RSA key: SHA-256 over the required members in name order, base64url. */
        fun thumbprint(n: String, e: String): String =
            base64Url(MessageDigest.getInstance("SHA-256").digest("""{"e":"$e","kty":"RSA","n":"$n"}""".toByteArray(Charsets.US_ASCII)))

        fun base64Url(bytes: ByteArray): String = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)

        private fun unsigned(value: BigInteger): ByteArray {
            val bytes = value.toByteArray()
            return if (bytes.size > 1 && bytes[0] == 0.toByte()) bytes.copyOfRange(1, bytes.size) else bytes
        }
    }
}
