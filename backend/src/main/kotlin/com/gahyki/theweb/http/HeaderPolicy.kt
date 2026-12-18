package com.gahyki.theweb.http

import com.gahyki.theweb.contract.AppContract
import jakarta.servlet.http.HttpServletResponse

/** The headers on every answer: helmet 9's defaults, in its order, plus Permissions-Policy. */
object HeaderPolicy {
    const val PERMISSIONS = "camera=(), microphone=(), geolocation=()"

    val HEADERS: List<Pair<String, String>> = listOf(
        "Content-Security-Policy" to
            "default-src 'self';base-uri 'self';font-src 'self' https: data:;form-action 'self';frame-ancestors 'self';" +
            "img-src 'self' data:;object-src 'none';script-src 'self';script-src-attr 'none';style-src 'self' https: 'unsafe-inline';" +
            "upgrade-insecure-requests",
        "Cross-Origin-Opener-Policy" to "same-origin",
        "Cross-Origin-Resource-Policy" to "same-origin",
        "Origin-Agent-Cluster" to "?1",
        "Referrer-Policy" to "no-referrer",
        "Strict-Transport-Security" to "max-age=31536000; includeSubDomains",
        "X-Content-Type-Options" to "nosniff",
        "X-DNS-Prefetch-Control" to "off",
        "X-Download-Options" to "noopen",
        "X-Frame-Options" to "SAMEORIGIN",
        "X-Permitted-Cross-Domain-Policies" to "none",
        "X-XSS-Protection" to "0",
        "Permissions-Policy" to PERMISSIONS,
    )

    /** The policy, plus `no-store` under /api, which a route may replace. */
    fun apply(response: HttpServletResponse, api: Boolean) {
        for ((name, value) in HEADERS) response.setHeader(name, value)
        if (api) response.setHeader("Cache-Control", "no-store")
    }

    /** Whether the path's first segment is `api`, in any case: /api, /api/x, /API/x, never /apiary. */
    fun isApiPath(path: String): Boolean {
        if (!path.startsWith("/")) return false
        val end = path.indexOf('/', 1).let { if (it == -1) path.length else it }
        return path.substring(1, end).equals("api", ignoreCase = true)
    }
}

/** The headers on every gate answer: the sandbox CSP (the landing swaps in the site's), noindex and no-store. */
object GateHeaders {
    fun apply(response: HttpServletResponse) {
        response.setHeader("Content-Security-Policy", AppContract.current.sandboxCsp)
        response.setHeader("X-Robots-Tag", "noindex")
        response.setHeader("Permissions-Policy", HeaderPolicy.PERMISSIONS)
        response.setHeader("Cache-Control", "no-store")
    }
}
