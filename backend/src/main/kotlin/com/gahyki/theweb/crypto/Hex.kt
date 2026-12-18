package com.gahyki.theweb.crypto

object Hex {
    private const val DIGITS = "0123456789abcdef"

    fun encode(bytes: ByteArray): String {
        val out = StringBuilder(bytes.size * 2)
        for (byte in bytes) {
            val b = byte.toInt() and 0xff
            out.append(DIGITS[b shr 4]).append(DIGITS[b and 0xf])
        }
        return out.toString()
    }

    /** Lowercase hex only, as Better Auth writes it; null for anything else. */
    fun decode(text: String): ByteArray? {
        if (text.length % 2 != 0) return null
        val out = ByteArray(text.length / 2)
        for (i in out.indices) {
            val high = DIGITS.indexOf(text[2 * i])
            val low = DIGITS.indexOf(text[2 * i + 1])
            if (high < 0 || low < 0) return null
            out[i] = (high * 16 + low).toByte()
        }
        return out
    }
}
