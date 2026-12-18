package com.gahyki.theweb.validation

import java.security.MessageDigest

/** Exact patterns: they match the whole input, with ASCII classes written out. */
object Patterns {
    val INVITE_TOKEN = Regex("[A-Za-z0-9]{32}")
    val TOTP_CODE = Regex("[0-9]{6}")
    val BACKUP_CODE = Regex("[A-Za-z0-9]{5}-[A-Za-z0-9]{5}")

    /** The pattern as zod writes it in a message, e.g. `/^[0-9]{6}$/`. */
    fun shown(pattern: Regex): String = "/^${pattern.pattern}$/"
}

/** Comparisons whose time doesn't depend on where the inputs differ. */
object ConstantTime {
    fun equals(a: String, b: String): Boolean =
        MessageDigest.isEqual(a.toByteArray(Charsets.UTF_8), b.toByteArray(Charsets.UTF_8))

    fun equals(a: ByteArray, b: ByteArray): Boolean = MessageDigest.isEqual(a, b)

    /** Whether `code` is one of `candidates`, comparing with every one of them. */
    fun contains(candidates: List<String>, code: String, compare: (String, String) -> Boolean = ::equals): Boolean {
        var found = false
        for (candidate in candidates) {
            if (compare(candidate, code)) found = true
        }
        return found
    }
}

/** String.prototype.trim: JavaScript's whitespace and line terminators, nothing else. */
fun String.jsTrim(): String {
    var start = 0
    var end = length
    while (start < end && isJsSpace(this[start])) start++
    while (end > start && isJsSpace(this[end - 1])) end--
    return substring(start, end)
}

fun isJsSpace(c: Char): Boolean = when (c) {
    '\t', '\n', '\u000b', '\u000c', '\r', ' ', '\u00a0', '\u1680', '\u2028', '\u2029', '\u202f', '\u205f', '\u3000', '\ufeff' -> true
    in '\u2000'..'\u200a' -> true
    else -> false
}
