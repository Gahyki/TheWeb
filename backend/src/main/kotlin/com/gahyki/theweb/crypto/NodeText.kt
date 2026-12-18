package com.gahyki.theweb.crypto

import java.nio.ByteBuffer
import java.nio.CharBuffer
import java.nio.charset.CodingErrorAction
import java.text.Normalizer

/** Text the way Node turns it into bytes and normalizes it, so stored hashes match. */
object NodeText {
    private val REPLACEMENT = byteArrayOf(0xEF.toByte(), 0xBF.toByte(), 0xBD.toByte())

    /** UTF-8 as Node's TextEncoder writes it: an unpaired surrogate becomes U+FFFD, not `?`. */
    fun utf8(text: String): ByteArray {
        val encoder = Charsets.UTF_8.newEncoder()
            .onMalformedInput(CodingErrorAction.REPLACE)
            .onUnmappableCharacter(CodingErrorAction.REPLACE)
            .replaceWith(REPLACEMENT)
        val buffer = encoder.encode(CharBuffer.wrap(text))
        return ByteArray(buffer.remaining()).also { buffer.get(it) }
    }

    /** UTF-8 read as TextDecoder reads it: bad bytes become U+FFFD. */
    fun fromUtf8(bytes: ByteArray): String = Charsets.UTF_8.newDecoder()
        .onMalformedInput(CodingErrorAction.REPLACE)
        .onUnmappableCharacter(CodingErrorAction.REPLACE)
        .decode(ByteBuffer.wrap(bytes))
        .toString()

    /**
     * String.prototype.normalize("NFKC") as Node 26 (Unicode 17) does it. Java 25 knows Unicode
     * 16, which leaves U+A7F1 alone where Unicode 17 makes it S; a test pins every code point.
     */
    fun nfkc(text: String): String = Normalizer.normalize(text.replace('\ua7f1', 'S'), Normalizer.Form.NFKC)
}
