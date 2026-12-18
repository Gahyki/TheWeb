package com.gahyki.theweb.validation

/** IP literals, parsed strictly and without any lookup. */
object IpText {
    private val V4 = Regex("(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])\\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])")
    private val GROUP = Regex("[0-9A-Fa-f]{1,4}")

    fun isV4(text: String): Boolean = V4.matches(text)

    fun isLoopbackV4(text: String): Boolean = isV4(text) && text.startsWith("127.")

    fun isLiteral(text: String): Boolean = isV4(text) || v6Groups(text) != null

    /** The eight 16-bit groups of an IPv6 address, or null. A trailing dotted IPv4 counts as two. */
    fun v6Groups(text: String): IntArray? {
        if (text.isEmpty() || text.length > 45 || ':' !in text) return null
        var body = text
        var tail: IntArray? = null
        val lastColon = body.lastIndexOf(':')
        val last = body.substring(lastColon + 1)
        if ('.' in last) {
            if (!isV4(last)) return null
            val b = last.split('.').map { it.toInt() }
            tail = intArrayOf((b[0] shl 8) or b[1], (b[2] shl 8) or b[3])
            body = body.substring(0, lastColon + 1) + "0:0"
        }
        val halves = body.split("::")
        if (halves.size > 2) return null
        fun groups(part: String): List<Int>? {
            if (part.isEmpty()) return emptyList()
            val items = part.split(':')
            if (items.any { !GROUP.matches(it) }) return null
            return items.map { it.toInt(16) }
        }
        val left = groups(halves[0]) ?: return null
        val out: List<Int>
        if (halves.size == 2) {
            val right = groups(halves[1]) ?: return null
            if (left.size + right.size > 7) return null
            out = left + List(8 - left.size - right.size) { 0 } + right
        } else {
            if (left.size != 8) return null
            out = left
        }
        val array = out.toIntArray()
        if (tail != null) {
            array[6] = tail[0]
            array[7] = tail[1]
        }
        return array
    }
}
