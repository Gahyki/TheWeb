package com.gahyki.theweb.http

import com.gahyki.theweb.text.JsUri
import java.io.ByteArrayOutputStream

/**
 * `application/x-www-form-urlencoded`, strictly, for the OAuth bodies and the authorize query:
 * visible ASCII only, `+` for a space, every `%` followed by two hex digits, the decoded bytes
 * strict UTF-8, and no parameter twice (RFC 6749 section 3.1). Empty parts are skipped.
 */
object FormCodec {
    const val MALFORMED = "The parameters are not a valid form."
    const val REPEATED = "A parameter is repeated."
    const val QUERY_TOO_LONG = "The query is too long."

    /** The longest query `decodeQuery` reads. */
    const val MAX_QUERY = 4096

    sealed interface Result {
        data class Ok(val fields: Map<String, String>) : Result

        data class Refused(val description: String) : Result
    }

    private const val UNRESERVED = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"
    private const val HEX = "0123456789ABCDEF"

    fun decode(text: String): Result {
        val fields = LinkedHashMap<String, String>()
        for (part in text.split('&')) {
            if (part.isEmpty()) continue
            val eq = part.indexOf('=')
            val name = decodeComponent(if (eq < 0) part else part.substring(0, eq)) ?: return Result.Refused(MALFORMED)
            val value = decodeComponent(if (eq < 0) "" else part.substring(eq + 1)) ?: return Result.Refused(MALFORMED)
            if (name in fields) return Result.Refused(REPEATED)
            fields[name] = value
        }
        return Result.Ok(fields)
    }

    /** A request's raw query string, as sent: none is no parameters. */
    fun decodeQuery(query: String?): Result = when {
        query == null -> Result.Ok(emptyMap())
        query.length > MAX_QUERY -> Result.Refused(QUERY_TOO_LONG)
        else -> decode(query)
    }

    /** RFC 3986's unreserved characters as they are, every other UTF-8 byte as `%XX`. */
    fun encode(value: String): String {
        val out = StringBuilder(value.length)
        for (byte in value.toByteArray(Charsets.UTF_8)) {
            val b = byte.toInt() and 0xff
            if (b < 0x80 && b.toChar() in UNRESERVED) out.append(b.toChar()) else out.append('%').append(HEX[b shr 4]).append(HEX[b and 0xf])
        }
        return out.toString()
    }

    /** `name=value` pairs, each side encoded, joined with `&`, in the order given. */
    fun encode(fields: List<Pair<String, String>>): String = fields.joinToString("&") { (name, value) -> encode(name) + "=" + encode(value) }

    /** One name or value by the same rules, such as client_secret_basic's id and secret (RFC 6749 section 2.3.1); null when malformed. */
    fun decodeComponent(text: String): String? {
        val bytes = ByteArrayOutputStream(text.length)
        var i = 0
        while (i < text.length) {
            val c = text[i]
            when {
                c == '+' -> bytes.write(' '.code)
                c == '%' -> {
                    if (i + 2 >= text.length) return null
                    val high = hex(text[i + 1])
                    val low = hex(text[i + 2])
                    if (high < 0 || low < 0) return null
                    bytes.write(high * 16 + low)
                    i += 2
                }
                c in '!'..'~' -> bytes.write(c.code)
                else -> return null
            }
            i++
        }
        return JsUri.strictUtf8(bytes.toByteArray())
    }

    private fun hex(c: Char): Int = when (c) {
        in '0'..'9' -> c - '0'
        in 'a'..'f' -> c - 'a' + 10
        in 'A'..'F' -> c - 'A' + 10
        else -> -1
    }
}
