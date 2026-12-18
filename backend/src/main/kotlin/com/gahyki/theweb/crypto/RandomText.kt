package com.gahyki.theweb.crypto

import java.security.SecureRandom

/** Better Auth's random strings: rejection sampling over bytes, so every character is equally likely. */
class RandomText(private val random: SecureRandom = SecureRandom()) {
    fun string(length: Int, alphabet: String): String {
        require(length > 0 && alphabet.isNotEmpty())
        val maxValid = (256 / alphabet.length) * alphabet.length
        val buffer = ByteArray(length * 2)
        var index = buffer.size
        val out = StringBuilder(length)
        while (out.length < length) {
            if (index >= buffer.size) {
                random.nextBytes(buffer)
                index = 0
            }
            val value = buffer[index++].toInt() and 0xff
            if (value < maxValid) out.append(alphabet[value % alphabet.length])
        }
        return out.toString()
    }

    /** generateId: 32 characters from a-z, A-Z, 0-9, for row ids and session tokens. */
    fun id(length: Int = 32): String = string(length, ID)

    /** generateRandomString's default set, a-z 0-9 A-Z - _, for TOTP secrets and pending sign-ins. */
    fun text(length: Int): String = string(length, DEFAULT)

    companion object {
        const val LOWER = "abcdefghijklmnopqrstuvwxyz"
        const val UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
        const val DIGITS = "0123456789"
        const val ID = LOWER + UPPER + DIGITS
        const val DEFAULT = LOWER + DIGITS + UPPER + "-_"

        /** Backup codes and invite tokens use a-z 0-9 A-Z and a-z A-Z 0-9; the order matters for the same output. */
        const val BACKUP = LOWER + DIGITS + UPPER
    }
}
