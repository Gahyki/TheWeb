package com.gahyki.theweb.validation

import java.text.Normalizer

/**
 * The contact form's name and message: JavaScript's trim, then refusals on the raw text that's
 * left, then NFC, mapping and trim. Whitespace at either end is dropped, as today's trim did.
 */
object ContactText {
    sealed interface Result {
        data class Ok(val value: String) : Result

        /** A character the field doesn't take, or nothing left: today's message with its field. */
        data object Format : Result

        /** Too short or too long: today's generic message. */
        data object Length : Result
    }

    const val NAME_MAX = 100
    const val MESSAGE_MIN = 10
    const val MESSAGE_MAX = 5000

    /** Typographic punctuation phone keyboards put in, and the ASCII it becomes. */
    private val PUNCTUATION: Map<Char, String> = buildMap {
        for (c in "\u2018\u2019\u201a\u2032") put(c, "'")
        for (c in "\u201c\u201d\u201e\u2033") put(c, "\"")
        for (c in "\u2013\u2014\u2212") put(c, "-")
        put('\u2026', "...")
        for (c in "\u00a0\u2007\u202f") put(c, " ")
    }

    /** Printable ASCII, the Latin-1 letters and Latin Extended-A. */
    fun isNameChar(c: Char): Boolean =
        c in ' '..'~' || c in '\u00c0'..'\u00d6' || c in '\u00d8'..'\u00f6' || c in '\u00f8'..'\u00ff' ||
            c in '\u0100'..'\u017f'

    fun isMessageChar(c: Char): Boolean = c == '\t' || c == '\n' || c in ' '..'~'

    private fun isCombining(c: Char): Boolean = c in '\u0300'..'\u036f'

    fun name(raw: String): Result = clean(raw, ::isNameChar, combining = true, min = 1, max = NAME_MAX)

    fun message(raw: String): Result = clean(raw, ::isMessageChar, combining = false, min = MESSAGE_MIN, max = MESSAGE_MAX)

    private fun clean(raw: String, allowed: (Char) -> Boolean, combining: Boolean, min: Int, max: Int): Result {
        val core = raw.jsTrim()
        for (c in core) {
            if (!(allowed(c) || c in PUNCTUATION || (combining && isCombining(c)))) return Result.Format
        }
        val mapped = StringBuilder()
        for (c in Normalizer.normalize(core, Normalizer.Form.NFC)) mapped.append(PUNCTUATION[c] ?: c)
        val text = mapped.toString().jsTrim()
        if (text.isEmpty() || !text.all(allowed)) return Result.Format
        if (text.length < min || text.length > max) return Result.Length
        return Result.Ok(text)
    }
}
