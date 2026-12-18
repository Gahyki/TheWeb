package com.gahyki.theweb.validation

object Passwords {
    const val MIN_LENGTH = 12
    const val MAX_LENGTH = 128

    /**
     * A new password may hold no unpaired surrogate, no C0 or C1 control and no U+FFFD, which a
     * terminal or form that lost a character puts there. Lengths are checked apart.
     */
    fun isAcceptableNew(password: String): Boolean {
        var i = 0
        while (i < password.length) {
            val c = password[i]
            if (c.isHighSurrogate()) {
                if (i + 1 >= password.length || !password[i + 1].isLowSurrogate()) return false
                i += 2
                continue
            }
            if (c.isLowSurrogate()) return false
            if (c.code < 0x20 || c.code in 0x7f..0x9f || c == '\ufffd') return false
            i++
        }
        return true
    }
}
