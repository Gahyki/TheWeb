package com.gahyki.theweb.crypto

import com.gahyki.theweb.validation.ConstantTime
import org.bouncycastle.crypto.generators.SCrypt
import java.security.SecureRandom

/**
 * Better Auth's password hash: `<salt>:<key>`, where the salt is 16 random bytes as 32 hex
 * characters and key = scrypt(UTF-8 of NFKC(password), the salt's hex text, N=16384, r=16, p=1, 64).
 */
open class PasswordHash(
    private val random: SecureRandom = SecureRandom(),
    private val compare: (String, String) -> Boolean = ConstantTime::equals,
) {
    open fun hash(password: String): String {
        val salt = Hex.encode(ByteArray(16).also(random::nextBytes))
        return "$salt:${key(password, salt)}"
    }

    open fun verify(password: String, stored: String): Boolean {
        val parts = stored.split(":")
        if (parts.size < 2 || parts[0].isEmpty() || parts[1].isEmpty()) return false
        return compare(key(password, parts[0]), parts[1])
    }

    /** The same work as a real check, for an email with no account, so the answer takes as long. */
    open fun verifyDummy(password: String) {
        verify(password, DUMMY)
    }

    private fun key(password: String, salt: String): String =
        Hex.encode(SCrypt.generate(NodeText.utf8(NodeText.nfkc(password)), salt.toByteArray(Charsets.US_ASCII), N, R, P, LENGTH))

    companion object {
        const val N = 16384
        const val R = 16
        const val P = 1
        const val LENGTH = 64
        private const val DUMMY =
            "00000000000000000000000000000000:" +
                "00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000"
    }
}
