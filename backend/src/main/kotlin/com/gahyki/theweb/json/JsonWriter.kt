package com.gahyki.theweb.json

import java.math.BigDecimal
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Locale

/** JavaScript's Date.prototype.toJSON: UTC, always with milliseconds. */
object JsDate {
    private val format = DateTimeFormatter.ofPattern("uuuu-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.ROOT).withZone(ZoneOffset.UTC)

    fun format(instant: Instant): String = format.format(instant)
}

/**
 * Writes JSON the way JSON.stringify does: keys in the map's order, the same escapes
 * (lowercase \u00xx, `/` left alone, lone surrogates as \udxxx) and JavaScript's number format.
 */
object JsonWriter {
    fun write(value: Any?): String = StringBuilder().also { append(it, value) }.toString()

    fun bytes(value: Any?): ByteArray = write(value).toByteArray(Charsets.UTF_8)

    private fun append(out: StringBuilder, value: Any?) {
        when (value) {
            null, JsonNull -> out.append("null")
            is String -> string(out, value)
            is Boolean -> out.append(value)
            is Int, is Long, is Short, is Byte -> out.append(value.toString())
            is Double -> out.append(number(value))
            is Float -> out.append(number(value.toDouble()))
            is Instant -> string(out, JsDate.format(value))
            is Enum<*> -> string(out, value.toString())
            is JsonString -> string(out, value.value)
            is JsonNumber -> out.append(number(value.text.toDouble()))
            is JsonBool -> out.append(value.value)
            is JsonArray -> list(out, value.items)
            is JsonObject -> map(out, value.fields)
            is Map<*, *> -> map(out, value)
            is Iterable<*> -> list(out, value)
            is Array<*> -> list(out, value.asList())
            else -> throw IllegalArgumentException("Can't write ${value::class.simpleName} as JSON.")
        }
    }

    private fun map(out: StringBuilder, map: Map<*, *>) {
        out.append('{')
        var first = true
        for ((key, item) in map) {
            if (!first) out.append(',')
            first = false
            string(out, key as String)
            out.append(':')
            append(out, item)
        }
        out.append('}')
    }

    private fun list(out: StringBuilder, items: Iterable<*>) {
        out.append('[')
        var first = true
        for (item in items) {
            if (!first) out.append(',')
            first = false
            append(out, item)
        }
        out.append(']')
    }

    fun string(out: StringBuilder, text: String) {
        out.append('"')
        var i = 0
        while (i < text.length) {
            val c = text[i]
            when {
                c == '"' -> out.append("\\\"")
                c == '\\' -> out.append("\\\\")
                c == '\b' -> out.append("\\b")
                c == '\u000c' -> out.append("\\f")
                c == '\n' -> out.append("\\n")
                c == '\r' -> out.append("\\r")
                c == '\t' -> out.append("\\t")
                c < ' ' -> out.append("\\u").append(hex4(c))
                c.isHighSurrogate() && i + 1 < text.length && text[i + 1].isLowSurrogate() -> {
                    out.append(c).append(text[i + 1])
                    i++
                }
                c.isSurrogate() -> out.append("\\u").append(hex4(c))
                else -> out.append(c)
            }
            i++
        }
        out.append('"')
    }

    private fun hex4(c: Char): String = c.code.toString(16).padStart(4, '0')

    /** Number.prototype.toString for a finite double; NaN and infinities are null, as in JSON.stringify. */
    fun number(value: Double): String {
        if (value.isNaN() || value.isInfinite()) return "null"
        if (value == 0.0) return "0"
        val decimal = BigDecimal(value.toString()).stripTrailingZeros()
        val digits = decimal.unscaledValue().abs().toString()
        val k = digits.length
        val n = k - decimal.scale()
        val sign = if (value < 0) "-" else ""
        val body = when {
            n in k..21 -> digits + "0".repeat(n - k)
            n in 1..21 -> digits.substring(0, n) + "." + digits.substring(n)
            n in -5..0 -> "0." + "0".repeat(-n) + digits
            else -> {
                val exponent = n - 1
                val mantissa = if (k == 1) digits else digits[0] + "." + digits.substring(1)
                mantissa + "e" + (if (exponent >= 0) "+" else "-") + kotlin.math.abs(exponent)
            }
        }
        return sign + body
    }
}
