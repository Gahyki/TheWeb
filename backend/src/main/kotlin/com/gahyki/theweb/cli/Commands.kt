package com.gahyki.theweb.cli

import com.gahyki.theweb.contract.RegistrationContract
import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.invites.InviteBook
import com.gahyki.theweb.invites.OwnerError
import com.gahyki.theweb.validation.Email
import com.gahyki.theweb.validation.jsTrim
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Locale

/**
 * An email as the CLI takes one: trimmed, refused unless it could name an account, then lowercased.
 * The check comes first, as lowercasing would turn the Kelvin sign (U+212A) into k.
 */
fun cliEmail(text: String): String {
    val trimmed = text.jsTrim()
    if (!Email.isAccountEmail(trimmed)) throw OwnerError("That is not an email address.")
    return trimmed.lowercase(Locale.ROOT)
}

private val UTC: DateTimeFormatter = DateTimeFormatter.ofPattern("uuuu-MM-dd'T'HH:mm:ss'Z'", Locale.ROOT).withZone(ZoneOffset.UTC)

/** toISOString without the milliseconds. */
fun utc(instant: Instant): String = UTC.format(instant)

/** Emails here are as cliEmail leaves them. */
sealed interface InviteArgs {
    data class Create(val email: String, val role: Role) : InviteArgs
    data object List : InviteArgs
    data class Cancel(val email: String) : InviteArgs
}

object InviteCommand {
    val USAGE = listOf(
        "Usage:",
        "  npm run owner:invite <email> [member|premium]  Make an invite link for <email> (member by default)",
        "  npm run owner:invite list                      Show the open invites",
        "  npm run owner:invite cancel <email>            Cancel the open invite for <email>",
    ).joinToString("\n")

    /**
     * owner:invite's arguments, or null when they don't fit USAGE; an email that can't name an
     * account is refused. Needs no settings or database.
     */
    fun parse(args: List<String>): InviteArgs? {
        if (args.isEmpty() || args.size > 2) return null
        val (first, second) = args[0] to args.getOrNull(1)
        if (first == "list") return if (second == null) InviteArgs.List else null
        if (first == "cancel") return second?.let { InviteArgs.Cancel(cliEmail(it)) }
        val role = when (second ?: "member") {
            "member" -> Role.MEMBER
            "premium" -> Role.PREMIUM
            else -> return null
        }
        return InviteArgs.Create(cliEmail(first), role)
    }

    fun inviteLink(baseUrl: String, token: String): String =
        "$baseUrl/sign-in#${RegistrationContract.current.inviteFragment}=$token"

    /** Runs a parsed command against the invite book; returns the exit code. */
    fun run(command: InviteArgs, book: InviteBook, baseUrl: String, ownerEmail: String, now: Instant, say: (String) -> Unit): Int {
        val contract = RegistrationContract.current
        when (command) {
            InviteArgs.List -> {
                val invites = book.list(now)
                for (invite in invites) {
                    say(
                        "${invite.email} (${invite.role}): created ${utc(invite.createdAt)}, expires ${utc(invite.expiresAt)}," +
                            " setup started ${if (invite.started) "yes" else "no"}, wrong codes ${invite.wrongCodes}/${contract.inviteWrongCodes}",
                    )
                }
                if (invites.isEmpty()) say("No open invites.")
                return 0
            }
            is InviteArgs.Cancel -> {
                val email = command.email
                if (book.cancel(email, now) == 0) {
                    say("No open invite for $email.")
                    return 1
                }
                say("Cancelled the invite for $email.")
                return 0
            }
            is InviteArgs.Create -> {
                val invite = book.create(ownerEmail, command.email, command.role, now)
                say("Invite for ${invite.email} (${invite.role}): works until ${utc(invite.expiresAt)} (${contract.inviteDays} days), once.")
                say("  ${inviteLink(baseUrl, invite.token)}")
                say("Send it yourself; anyone with the link can register as ${invite.email}.")
                if (invite.replaced) say("The earlier invite for ${invite.email} no longer works.")
                return 0
            }
        }
    }
}

data class RoleArgs(val email: String, val role: Role)

object RoleCommand {
    val USAGE = listOf(
        "Usage:",
        "  npm run owner:role <email> premium  Make <email>'s member account a premium account",
        "  npm run owner:role <email> member   Make <email>'s premium account a member account",
    ).joinToString("\n")

    /**
     * owner:role's arguments, or null when they don't fit USAGE; an email that can't name an
     * account is refused. Needs no settings or database.
     */
    fun parse(args: List<String>): RoleArgs? {
        if (args.size != 2) return null
        val role = when (args[1]) {
            "member" -> Role.MEMBER
            "premium" -> Role.PREMIUM
            else -> return null
        }
        return RoleArgs(cliEmail(args[0]), role)
    }

    /**
     * Moves an invited account between member and premium, never to or from the owner. The owner
     * account must be in place. Returns the exit code.
     */
    fun run(command: RoleArgs, setup: OwnerSetup, store: OwnerStore, ownerEmail: String, now: Instant, say: (String) -> Unit): Int {
        setup.requireOwner(ownerEmail)
        val email = command.email
        if (email == ownerEmail) throw OwnerError("That is the owner's email; the owner's role can't change.")
        val user = store.findUserByEmail(email) ?: throw OwnerError("No account for $email.")
        val role = Role.parse(user.role)
        if (role == null || role !in Role.INVITABLE) throw OwnerError("$email isn't a member or premium account; only those change role.")
        if (role == command.role) {
            say("$email is already a ${command.role} account.")
            return 0
        }
        // Only a member or premium row changes, so this can never touch the owner's.
        if (!store.changeRole(user.id, command.role, now)) {
            throw OwnerError("$email's account changed while this ran; nothing changed. Run the command again.")
        }
        say("$email is now a ${command.role} account; it was a $role account. Their sessions stay, and their next page uses the new role.")
        return 0
    }
}
