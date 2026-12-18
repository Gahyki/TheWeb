package com.gahyki.theweb.events

import com.gahyki.theweb.contract.Role
import java.time.Instant

enum class EventKind { OWN, COUNTED }

/** One answer for the sign-in log. */
data class AuthEvent(
    /** The auth path without /api/auth, e.g. "/sign-in/email". */
    val path: String,
    val status: Int,
    val code: String?,
    val account: Role?,
    /** ClientIp's value, or null. */
    val ip: String?,
    /** The raw header; the sink cuts it to USER_AGENT_MAX. */
    val userAgent: String?,
    val kind: EventKind,
    val at: Instant,
) {
    companion object {
        /** How much of a User-Agent the log, sessions and alerts keep. */
        const val USER_AGENT_MAX = 256
    }
}

/** Returns once the row is written or the write failed; never throws. */
fun interface AuthEventSink {
    fun record(event: AuthEvent)
}
