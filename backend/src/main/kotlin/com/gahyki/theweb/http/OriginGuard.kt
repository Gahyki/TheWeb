package com.gahyki.theweb.http

import com.gahyki.theweb.validation.IpText
import com.gahyki.theweb.config.Logs
import com.gahyki.theweb.config.Settings
import jakarta.servlet.http.HttpServletRequest
import java.time.Clock
import java.util.Locale
import java.util.concurrent.atomic.AtomicLong

/**
 * Host first, then Origin, on every POST: no Referer fallback, and no pass for a request that
 * carries neither cookies nor Origin. HOST_ONLY checks the Host alone: its callers are servers,
 * which send no Origin.
 */
class OriginGuard(private val settings: Settings, private val clock: Clock) {
    data class Refused(val code: String?, val reply: Reply)

    private val lastHostLog = AtomicLong(Long.MIN_VALUE)

    fun check(request: HttpServletRequest, guard: Guard): Refused? {
        if (guard == Guard.NONE) return null
        if (!hostAllowed(request.getHeader("Host"))) {
            return when (guard) {
                Guard.SIGN_IN -> invalidOrigin()
                Guard.HOST_ONLY -> Refused(INVALID_REQUEST, Reply.oauthError(400, INVALID_REQUEST, "Request host is not allowed."))
                else -> siteRefusal()
            }
        }
        if (guard == Guard.HOST_ONLY) return null
        val origin = request.getHeader("Origin")
        return when (guard) {
            Guard.SIGN_IN -> {
                val signIn = settings.signIn ?: return invalidOrigin()
                if (request.getHeader("Sec-Fetch-Site") == "cross-site" && request.getHeader("Sec-Fetch-Mode") == "navigate") {
                    Refused(
                        "CROSS_SITE_NAVIGATION_LOGIN_BLOCKED",
                        Reply.authError(
                            403,
                            "Cross-site navigation login blocked. This request appears to be a CSRF attack.",
                            "CROSS_SITE_NAVIGATION_LOGIN_BLOCKED",
                        ),
                    )
                } else if (origin == null || origin == "null") {
                    Refused("MISSING_OR_NULL_ORIGIN", Reply.authError(403, "Missing or null Origin", "MISSING_OR_NULL_ORIGIN"))
                } else if (origin != signIn.baseUrl) {
                    invalidOrigin()
                } else {
                    null
                }
            }
            Guard.SITE -> if (origin != null && origin in settings.appOrigins) null else siteRefusal()
            Guard.NONE, Guard.HOST_ONLY -> null
        }
    }

    private fun invalidOrigin() = Refused("INVALID_ORIGIN", Reply.authError(403, "Invalid origin", "INVALID_ORIGIN"))

    private fun siteRefusal() = Refused(null, Reply.apiError(403, "Request origin is not allowed."))

    fun hostAllowed(header: String?): Boolean {
        val parsed = header?.let(::parseHost)
        if (parsed != null && settings.hostAllowed(parsed.first, parsed.second)) return true
        logRefusedHost(header ?: "")
        return false
    }

    private fun logRefusedHost(host: String) {
        val now = clock.millis()
        val last = lastHostLog.get()
        if (last != Long.MIN_VALUE && now - last < 60_000) return
        if (!lastHostLog.compareAndSet(last, now)) return
        Logs.warn("Host not allowed: ${shown(host)}")
    }

    companion object {
        const val INVALID_REQUEST = "invalid_request"

        /** At most 64 characters, anything outside printable ASCII as `?`. */
        fun shown(host: String): String = host.take(64).map { if (it in ' '..'~') it else '?' }.joinToString("")

        /** `host` or `host:port` or `[v6]:port`, lowercased; null when it isn't one. */
        fun parseHost(header: String): Pair<String, Int?>? {
            val value = header.trim().lowercase(Locale.ROOT)
            if (value.isEmpty()) return null
            val host: String
            val portText: String?
            if (value.startsWith("[")) {
                val close = value.indexOf(']')
                if (close < 0) return null
                host = value.substring(0, close + 1)
                if (IpText.v6Groups(host.substring(1, host.length - 1)) == null) return null
                val rest = value.substring(close + 1)
                portText = if (rest.isEmpty()) null else if (rest.startsWith(":")) rest.substring(1) else return null
            } else {
                val colon = value.indexOf(':')
                host = if (colon < 0) value else value.substring(0, colon)
                portText = if (colon < 0) null else value.substring(colon + 1)
            }
            if (host.isEmpty() || !host.all { it in 'a'..'z' || it in '0'..'9' || it == '.' || it == '-' || it in "[]:" }) return null
            val port = portText?.let {
                if (it.isEmpty() || it.length > 5 || it.any { c -> c !in '0'..'9' }) return null
                it.toInt().takeIf { p -> p in 1..65535 } ?: return null
            }
            return host to port
        }
    }
}
