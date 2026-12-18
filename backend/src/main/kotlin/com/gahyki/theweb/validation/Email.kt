package com.gahyki.theweb.validation

/** The two email rules; both ASCII only. */
object Email {
    private val LABEL = Regex("[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?")
    private val LAST_LABEL = Regex("[A-Za-z]{2,63}")

    const val MAX_LENGTH = 254
    const val MAX_LOCAL = 64

    /**
     * For emails that may already belong to an account: sign-in, AUTH_OWNER_EMAIL, a stored invite.
     * zod 4.6.7's z.email() pattern, which Better Auth uses at sign-in, so every account that signs
     * in today passes, written out by hand because Java's regex engine recurses once per dot and
     * overflows the stack on long input; a test checks it against the pattern.
     */
    fun isAccountEmail(email: String): Boolean {
        val at = email.indexOf('@')
        if (at <= 0 || email.indexOf('@', at + 1) >= 0) return false
        val local = email.substring(0, at)
        if (local.split('.').any { segment -> segment.isEmpty() || !segment.all(::isLocalChar) }) return false
        if (local.last() == '\'') return false
        val labels = email.substring(at + 1).split('.')
        if (labels.size < 2) return false
        for (label in labels.dropLast(1)) {
            if (label.isEmpty() || !isAlnum(label[0]) || !label.all { isAlnum(it) || it == '-' }) return false
        }
        val last = labels.last()
        return last.length >= 2 && last.all { it in 'A'..'Z' || it in 'a'..'z' }
    }

    private fun isAlnum(c: Char) = c in 'A'..'Z' || c in 'a'..'z' || c in '0'..'9'

    private fun isLocalChar(c: Char) = isAlnum(c) || c == '_' || c == '\'' || c == '+' || c == '-'

    /** The new rule without its 254 cap, for callers that report the cap apart. */
    fun hasNewEmailForm(email: String): Boolean {
        if (!isAccountEmail(email)) return false
        val at = email.indexOf('@')
        if (at > MAX_LOCAL) return false
        val labels = email.substring(at + 1).split('.')
        if (labels.size < 2) return false
        if (!labels.dropLast(1).all { LABEL.matches(it) }) return false
        return LAST_LABEL.matches(labels.last())
    }

    /** For emails that become new data: invites, contact, a new owner account. */
    fun isNewEmail(email: String): Boolean = email.length <= MAX_LENGTH && hasNewEmailForm(email)
}
