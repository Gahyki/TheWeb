package com.gahyki.theweb.http

import com.gahyki.theweb.text.JsUri
import com.gahyki.theweb.text.UriError
import com.gahyki.theweb.validation.jsTrim

object Cookies {
    /**
     * Parses a Cookie header the way better-call does, quirks included: the first copy of a
     * name wins, names and values are trimmed, a value starting with `"` loses its first and
     * last character, and a value is percent-decoded only when it holds `%`.
     */
    fun parse(header: String?): Map<String, String> {
        val cookies = LinkedHashMap<String, String>()
        if (header == null) return cookies
        var index = 0
        while (index < header.length) {
            val eq = header.indexOf('=', index)
            if (eq == -1) break
            var end = header.indexOf(';', index)
            if (end == -1) {
                end = header.length
            } else if (end < eq) {
                index = header.lastIndexOf(';', eq - 1) + 1
                continue
            }
            val key = header.substring(index, eq).jsTrim()
            if (key !in cookies) {
                var value = header.substring(eq + 1, end).jsTrim()
                if (value.isNotEmpty() && value[0] == '"') value = if (value.length >= 2) value.substring(1, value.length - 1) else ""
                cookies[key] = tryDecode(value)
            }
            index = end + 1
        }
        return cookies
    }

    private fun tryDecode(value: String): String = try {
        if ('%' in value) JsUri.decodeComponent(value) else value
    } catch (_: UriError) {
        value
    }
}

/** Better Auth's cookie names and the Set-Cookie lines it writes. */
class AuthCookies(val prefix: String, private val secure: Boolean) {
    val sessionToken = "${prefix}better-auth.session_token"
    val twoFactor = "${prefix}better-auth.two_factor"
    val sessionData = "${prefix}better-auth.session_data"
    val dontRemember = "${prefix}better-auth.dont_remember"

    /** `name=value; Max-Age=N; Path=/; HttpOnly; Secure; SameSite=Lax`, with Secure only under the prefix. */
    fun set(name: String, value: String, maxAge: Int?): String {
        val out = StringBuilder("$name=$value")
        if (maxAge != null) out.append("; Max-Age=").append(maxAge)
        out.append("; Path=/; HttpOnly")
        if (secure) out.append("; Secure")
        out.append("; SameSite=Lax")
        return out.toString()
    }

    fun expire(name: String): String = set(name, "", 0)

    companion object {
        const val SESSION_MAX_AGE = 86_400
        const val TWO_FACTOR_MAX_AGE = 600
    }
}
