package com.gahyki.theweb.text

import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction

class UriError(message: String) : RuntimeException(message)

/** JavaScript's encodeURIComponent and decodeURIComponent, which Java's URLEncoder doesn't match. */
object JsUri {
    private const val UNRESERVED = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()"
    private const val HEX = "0123456789ABCDEF"

    fun encodeComponent(text: String): String {
        val out = StringBuilder(text.length)
        var i = 0
        while (i < text.length) {
            val c = text[i]
            if (c in UNRESERVED) {
                out.append(c)
                i++
                continue
            }
            val codePoint: Int
            if (c.isHighSurrogate()) {
                if (i + 1 >= text.length || !text[i + 1].isLowSurrogate()) throw UriError("URI malformed")
                codePoint = Character.toCodePoint(c, text[i + 1])
                i += 2
            } else {
                if (c.isLowSurrogate()) throw UriError("URI malformed")
                codePoint = c.code
                i++
            }
            for (byte in String(Character.toChars(codePoint)).toByteArray(Charsets.UTF_8)) {
                val b = byte.toInt() and 0xff
                out.append('%').append(HEX[b shr 4]).append(HEX[b and 0xf])
            }
        }
        return out.toString()
    }

    fun decodeComponent(text: String): String {
        if ('%' !in text) return text
        val out = StringBuilder(text.length)
        var i = 0
        while (i < text.length) {
            val c = text[i]
            if (c != '%') {
                out.append(c)
                i++
                continue
            }
            val bytes = ByteArrayOutputStream()
            while (i < text.length && text[i] == '%') {
                if (i + 2 >= text.length) throw UriError("URI malformed")
                val high = Character.digit(text[i + 1], 16)
                val low = Character.digit(text[i + 2], 16)
                if (high < 0 || low < 0 || !isAsciiHex(text[i + 1]) || !isAsciiHex(text[i + 2])) throw UriError("URI malformed")
                bytes.write(high * 16 + low)
                i += 3
            }
            out.append(strictUtf8(bytes.toByteArray()) ?: throw UriError("URI malformed"))
        }
        return out.toString()
    }

    private fun isAsciiHex(c: Char) = c in '0'..'9' || c in 'a'..'f' || c in 'A'..'F'

    /** The bytes as UTF-8, or null when they aren't valid UTF-8. */
    fun strictUtf8(bytes: ByteArray): String? = try {
        Charsets.UTF_8.newDecoder()
            .onMalformedInput(CodingErrorAction.REPORT)
            .onUnmappableCharacter(CodingErrorAction.REPORT)
            .decode(ByteBuffer.wrap(bytes))
            .toString()
    } catch (_: CharacterCodingException) {
        null
    }
}
