package com.gahyki.theweb.http

import com.gahyki.theweb.validation.IpText
import jakarta.servlet.http.HttpServletRequest

/**
 * The client's address. With TRUST_PROXY_HOPS at 0 it is the socket's; with N it is the Nth
 * entry from the right of X-Forwarded-For, strictly parsed, or none at all.
 */
class ClientIp(private val hops: Int) {
    fun of(request: HttpServletRequest): String? {
        if (hops == 0) return canonical(request.remoteAddr ?: return null)
        val header = request.getHeaders("X-Forwarded-For")?.toList()?.joinToString(",") ?: return null
        val entries = header.split(',').map { it.trim(' ', '\t') }
        if (entries.size < hops) return null
        return canonical(entries[entries.size - hops])
    }

    companion object {
        /** IPv4 as written; IPv4-mapped IPv6 as IPv4; other IPv6 as eight lowercase groups of four. Null if not an address. */
        fun canonical(text: String): String? {
            if (IpText.isV4(text)) return text
            val groups = IpText.v6Groups(text) ?: return null
            if (groups.take(5).all { it == 0 } && groups[5] == 0xffff) {
                return "${groups[6] shr 8}.${groups[6] and 0xff}.${groups[7] shr 8}.${groups[7] and 0xff}"
            }
            return groups.joinToString(":") { it.toString(16).padStart(4, '0') }
        }

        /** Better Auth's normalizeIP: IPv4 as is, IPv6 masked to `prefix` bits, for limit keys and buckets. */
        fun subnet(ip: String, prefix: Int = 64): String {
            val groups = IpText.v6Groups(ip) ?: return ip
            var bits = prefix
            return groups.joinToString(":") { group ->
                val masked = when {
                    bits >= 16 -> group
                    bits <= 0 -> 0
                    else -> group and ((0xffff shl (16 - bits)) and 0xffff)
                }
                bits -= 16
                masked.toString(16).padStart(4, '0')
            }
        }
    }
}
