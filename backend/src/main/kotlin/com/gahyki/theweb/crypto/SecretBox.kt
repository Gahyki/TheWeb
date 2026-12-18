package com.gahyki.theweb.crypto

import org.bouncycastle.crypto.InvalidCipherTextException
import org.bouncycastle.crypto.modes.XChaCha20Poly1305
import org.bouncycastle.crypto.params.AEADParameters
import org.bouncycastle.crypto.params.KeyParameter
import java.security.MessageDigest
import java.security.SecureRandom

class Unreadable(message: String) : RuntimeException(message)

/**
 * Better Auth's symmetricEncrypt with a plain BETTER_AUTH_SECRET: XChaCha20-Poly1305 under
 * SHA-256 of the secret, stored as lowercase hex of nonce, ciphertext and tag. The `$ba$`
 * envelope, which only BETTER_AUTH_SECRETS writes, is refused as unreadable.
 */
class SecretBox(secret: String, private val random: SecureRandom = SecureRandom()) {
    private val key: ByteArray = MessageDigest.getInstance("SHA-256").digest(secret.toByteArray(Charsets.UTF_8))

    fun encrypt(plain: String): String {
        val nonce = ByteArray(NONCE).also(random::nextBytes)
        val sealed = run(true, nonce, NodeText.utf8(plain))
        return Hex.encode(nonce + sealed)
    }

    fun decrypt(stored: String): String {
        if (stored.startsWith(ENVELOPE)) throw Unreadable("The value uses the BETTER_AUTH_SECRETS envelope.")
        val bytes = Hex.decode(stored) ?: throw Unreadable("The value isn't hex.")
        if (bytes.size < NONCE + TAG) throw Unreadable("The value is too short.")
        val plain = try {
            run(false, bytes.copyOfRange(0, NONCE), bytes.copyOfRange(NONCE, bytes.size))
        } catch (_: InvalidCipherTextException) {
            throw Unreadable("The value doesn't open with this secret.")
        }
        return NodeText.fromUtf8(plain)
    }

    private fun run(encrypting: Boolean, nonce: ByteArray, input: ByteArray): ByteArray {
        val cipher = XChaCha20Poly1305()
        cipher.init(encrypting, AEADParameters(KeyParameter(key), TAG * 8, nonce))
        val out = ByteArray(cipher.getOutputSize(input.size))
        val written = cipher.processBytes(input, 0, input.size, out, 0)
        val total = written + cipher.doFinal(out, written)
        return if (total == out.size) out else out.copyOf(total)
    }

    override fun toString(): String = "SecretBox"

    companion object {
        const val NONCE = 24
        const val TAG = 16
        const val ENVELOPE = "\$ba\$"
    }
}
