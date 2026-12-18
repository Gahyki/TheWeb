package com.gahyki.theweb.registration

import com.gahyki.theweb.contract.RegistrationContract
import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.crypto.RandomText
import com.gahyki.theweb.db.Db
import com.gahyki.theweb.db.Ids
import com.gahyki.theweb.invites.CreatedInvite
import com.gahyki.theweb.invites.InviteBook
import com.gahyki.theweb.invites.OpenInvite
import com.gahyki.theweb.invites.OwnerError
import com.gahyki.theweb.validation.Email
import com.gahyki.theweb.validation.jsTrim
import java.time.Clock
import java.time.Instant
import java.util.Locale

/** An open invite: its record and when it ends. */
class Invite(val record: InviteRecord, val expiresAt: Instant)

/**
 * The owner's invites, as the TypeScript backend kept them: only the token's hash is stored, an
 * invite lasts 7 days, and a new one for an email replaces its open one.
 */
class InviteStore(private val rows: InviteRows, private val accounts: AccountLookup, private val random: RandomText) : InviteBook {
    private val ttlMs = RegistrationContract.current.inviteTtlMs

    /** The invite for `token` if it is open at `now`, else null. Reads only, apart from pruning. */
    fun read(token: String, now: Instant): Invite? {
        val row = rows.find(token) ?: return null
        val record = InviteRecord.parse(row.value) ?: return null
        return if (row.expiresAt > now) Invite(record, row.expiresAt) else null
    }

    override fun create(ownerEmail: String, email: String, role: Role, now: Instant): CreatedInvite {
        // Before the cancel below, so a caller that gets past the type can't end the email's open invite.
        if (role !in Role.INVITABLE) throw OwnerError("An invite is for a member or premium account; the owner can't be invited.")
        val trimmed = email.jsTrim()
        // The new email rule, before lowercasing, which would turn the Kelvin sign into k.
        if (!Email.isNewEmail(trimmed)) throw OwnerError("That is not an email address.")
        val address = trimmed.lowercase(Locale.ROOT)
        if (address == ownerEmail) throw OwnerError("That is the owner's email; the owner can't be invited.")
        val cancelled = cancel(address, now)
        // After the cancel, so a finish that used the old invite meanwhile is seen.
        accounts.findByEmail(address)?.let { existing ->
            val taken = "An account already exists for $address"
            val existingRole = Role.parse(existing.role)
            throw OwnerError(
                when {
                    existingRole == role -> "$taken; it is already a $role account."
                    existingRole == null || existingRole !in Role.INVITABLE -> "$taken."
                    else -> "$taken; it is a $existingRole account. To make it a $role account, run npm run owner:role $address $role."
                },
            )
        }
        val token = random.id()
        val expiresAt = Instant.ofEpochMilli(now.toEpochMilli() + ttlMs)
        val record = InviteRecord(address, role, now.toEpochMilli(), 0)
        rows.insert(token, record.serialize(), expiresAt)
        return CreatedInvite(address, role, token, expiresAt, cancelled > 0)
    }

    override fun list(now: Instant): List<OpenInvite> = open(now).map { (row, record) ->
        OpenInvite(
            email = record.email,
            role = record.role,
            createdAt = Instant.ofEpochMilli(record.createdAt),
            expiresAt = row.expiresAt,
            wrongCodes = record.wrongCodes.coerceIn(Int.MIN_VALUE.toLong(), Int.MAX_VALUE.toLong()).toInt(),
            started = record.setup != null,
        )
    }

    /**
     * Deletes the open invites for `email` until none is left. A start or a wrong code writes the
     * invite again under a new id, so a delete can miss it; after 5 rounds it gives up.
     */
    override fun cancel(email: String, now: Instant): Int {
        val address = normalized(email)
        var cancelled = 0
        var round = 0
        while (true) {
            val open = open(now).filter { (_, record) -> record.email == address }
            if (open.isEmpty()) return cancelled
            if (round == CANCEL_ROUNDS) throw OwnerError("The invite for $address is in use right now; run the command again.")
            for ((row, _) in open) cancelled += rows.delete(row.id)
            round++
        }
    }

    /** Unexpired invite rows, oldest invite first by its own time: a start or a wrong code writes its row again. */
    private fun open(now: Instant): List<Pair<InviteRows.Row, InviteRecord>> = rows.inviteRows()
        .mapNotNull { row -> InviteRecord.parse(row.value)?.takeIf { row.expiresAt > now }?.let { row to it } }
        .sortedBy { it.second.createdAt }

    private fun normalized(email: String) = email.jsTrim().lowercase(Locale.ROOT)

    companion object {
        const val CANCEL_ROUNDS = 5

        /** The store without a Spring context, for owner:invite. */
        fun open(db: Db, clock: Clock): InviteStore {
            val random = RandomText()
            return InviteStore(InviteRows(db, Ids(random), clock), AccountLookup(db), random)
        }
    }
}
