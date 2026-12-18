package com.gahyki.theweb.invites

import com.gahyki.theweb.contract.Role
import java.time.Instant

data class CreatedInvite(val email: String, val role: Role, val token: String, val expiresAt: Instant, val replaced: Boolean)

data class OpenInvite(val email: String, val role: Role, val createdAt: Instant, val expiresAt: Instant, val wrongCodes: Int, val started: Boolean)

/** A refusal the owner scripts print as `Error: <message>`. */
class OwnerError(message: String) : RuntimeException(message)

interface InviteBook {
    /** Throws OwnerError with today's messages. */
    fun create(ownerEmail: String, email: String, role: Role, now: Instant): CreatedInvite

    /** Open invites, oldest first. */
    fun list(now: Instant): List<OpenInvite>

    /** The number of invites cancelled; OwnerError when one is in use. */
    fun cancel(email: String, now: Instant): Int
}
