package com.gahyki.theweb.cli

import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.crypto.BackupCodes
import com.gahyki.theweb.crypto.PasswordHash
import com.gahyki.theweb.crypto.RandomText
import com.gahyki.theweb.crypto.SecretBox
import com.gahyki.theweb.crypto.Totp
import com.gahyki.theweb.crypto.Unreadable
import com.gahyki.theweb.invites.OwnerError
import com.gahyki.theweb.json.JsonWriter
import com.gahyki.theweb.validation.Email
import com.gahyki.theweb.validation.Passwords
import com.gahyki.theweb.validation.Patterns
import java.net.URI
import java.time.Clock

/** A TOTP setup in progress: the twoFactor row, not yet verified, and what the owner adds to the app. */
class Enrollment(val userId: String, val twoFactorId: String, val secret: String, val totpUri: String, val backupCodes: List<String>)

/** A BETTER_AUTH_SECRET owner:reset made, and whether this shell still exports the old one. */
class NewSecret(val value: String, val oldInShell: Boolean) {
    override fun toString(): String = "NewSecret"
}

/** Why owner:reset stops when the secret given can't read the current TOTP secret. */
const val UNREADABLE_SECRET_STOP =
    "This secret can't read your current authenticator key, so nothing changed. Run the script again with the secret" +
        " it was set up with, or answer yes to make a new one."

private const val OLD_IN_SHELL =
    " This shell still has the old BETTER_AUTH_SECRET: run unset BETTER_AUTH_SECRET before the next owner script, so it" +
        " asks for the new one."
private const val SAVE_NEW_SECRET = "in your password manager and as Vercel's BETTER_AUTH_SECRET (Production), if you haven't yet"

/** The owner scripts: owner:create, owner:reset, owner:check and owner:sign-out. */
class OwnerSetup(
    private val store: OwnerStore,
    private val prompts: Prompts,
    private val secret: String,
    private val clock: Clock,
    private val env: Map<String, String>,
    private val hasher: PasswordHash = PasswordHash(),
    private val random: RandomText = RandomText(),
) {
    private val box = SecretBox(secret)

    private fun oldInShell(newSecret: NewSecret) = if (newSecret.oldInShell) OLD_IN_SHELL else ""

    // Owner scripts name the account "Owner"; registration names the others after their role, "Member" or "Premium".
    private fun notOwnerMessage(email: String, user: UserRow, fix: String) =
        if (user.name == Role.OWNER.label) {
            "$email is a member account, made by an owner script from before invites. To make it the owner again, see Set up step 4 in docs/owner-sign-in.md."
        } else {
            "$email is a ${if (user.role == Role.PREMIUM.wire) "premium" else "member"} account, not the owner's. $fix"
        }

    /** The owner's user: `email`'s account, with the owner role. Otherwise the error says what to fix. */
    fun requireOwner(email: String): UserRow {
        val existing = store.findUserByEmail(email)
        if (existing != null) {
            if (!existing.isOwner) {
                throw OwnerError(notOwnerMessage(email, existing, "Run unset AUTH_OWNER_EMAIL, so the script reads the owner's email from the database."))
            }
            return existing
        }
        val owners = store.owners(2)
        if (owners.size == 1) {
            throw OwnerError(
                "The owner account is for ${owners[0].email}; run unset AUTH_OWNER_EMAIL, so the script reads it from the database," +
                    " or change the owner's email.",
            )
        }
        throw OwnerError("No account for $email.${if (owners.isEmpty()) " Run npm run owner:create." else ""}")
    }

    /** A new password: 12 to 128 UTF-16 units, and nothing a terminal that lost a character would put there. */
    private fun checkNewPassword(password: String) {
        if (password.length < Passwords.MIN_LENGTH || password.length > Passwords.MAX_LENGTH) {
            throw OwnerError("The password must be ${Passwords.MIN_LENGTH}–${Passwords.MAX_LENGTH} characters.")
        }
        if (!Passwords.isAcceptableNew(password)) {
            throw OwnerError("The password can't contain control characters, unpaired surrogates or U+FFFD (a character that didn't decode).")
        }
    }

    /** Creates the owner with a password. Sign-ups are off, so this goes around the HTTP routes. */
    fun createOwner(email: String, password: String): String {
        checkNewPassword(password)
        store.owners(1).firstOrNull()?.let { throw OwnerError("An account already exists for the owner: ${it.email}.") }
        if (store.findUserByEmail(email) != null) throw OwnerError("An account already exists for $email.")
        return store.createOwner(email, hasher.hash(password), clock.instant())
    }

    /**
     * owner:create up to TOTP setup: creates the owner, or asks the password of one without TOTP
     * yet. Returns the password. `emailFromShell` is false when the owner typed the email.
     */
    fun createOwnerIfMissing(email: String, emailFromShell: Boolean = true): String {
        val existing = store.findUserByEmail(email)
        if (existing != null && !existing.isOwner) {
            val fix = if (emailFromShell) {
                "Run unset AUTH_OWNER_EMAIL, then run npm run owner:create again and type the owner's email."
            } else {
                "Run npm run owner:create again and type the owner's email."
            }
            throw OwnerError(notOwnerMessage(email, existing, fix))
        }
        if (existing?.twoFactorEnabled == true) {
            throw OwnerError("Two-factor sign-in is already set up for $email. To start over, run npm run owner:reset.")
        }
        if (existing != null) return prompts.ask("Password for $email: ", hidden = true)
        // A new account's email is new data, so it gets the stricter rule.
        if (!Email.isNewEmail(email)) {
            throw OwnerError(
                "$email can't be a new account's email: it needs at most 64 characters before the @, domain labels of letters," +
                    " digits and inner hyphens, and at most 254 characters in all.",
            )
        }
        val password = prompts.askNewPassword("Password for $email")
        createOwner(email, password)
        prompts.say("Account created.")
        return password
    }

    private fun isCurrentPassword(user: UserRow, password: String): Boolean {
        val hash = store.credentialHash(user.id) ?: return false
        return hasher.verify(password, hash)
    }

    /** Checks the password and starts TOTP setup: a twoFactor row with a new secret and backup codes. */
    fun beginTotpEnrollment(email: String, password: String): Enrollment {
        val user = requireOwner(email)
        if (user.twoFactorEnabled == true) {
            throw OwnerError("Two-factor sign-in is already set up for this account. To start over, run npm run owner:reset.")
        }
        if (!isCurrentPassword(user, password)) throw OwnerError("That isn't the password for $email.")
        val secret = random.text(32)
        val codes = BackupCodes.generate(random)
        val twoFactorId = store.replaceTwoFactor(user.id, box.encrypt(secret), box.encrypt(JsonWriter.write(codes)))
        return Enrollment(user.id, twoFactorId, secret, Totp.uri(secret, user.email), codes)
    }

    /**
     * Confirms the first code, up to 3 tries, then signs out every session: any made before TOTP
     * was on never passed it. The code's step is stored, so the code works only once. Returns it.
     */
    fun finishTotpEnrollment(enrollment: Enrollment, nextCode: (retry: Boolean) -> String): Long {
        val key = Totp.key(enrollment.secret)
        for (tries in 1..3) {
            val code = nextCode(tries > 1)
            val step = if (Patterns.TOTP_CODE.matches(code)) Totp.verify(key, code, clock.millis()) else null
            if (step != null) {
                if (!store.finishEnrollment(enrollment.twoFactorId, enrollment.userId, step, clock.instant())) {
                    throw OwnerError("The setup changed while this ran; nothing was turned on. Run npm run owner:create again.")
                }
                return step
            }
        }
        throw OwnerError("Invalid code 3 times, so two-factor sign-in isn't on. Run npm run owner:create to set it up again.")
    }

    /** Sets up TOTP for the owner, then prints the backup codes once. */
    fun enrollTotp(email: String, password: String) {
        val enrollment = beginTotpEnrollment(email, password)
        prompts.say(
            "\nIf your authenticator app has an entry from an earlier owner:create or owner:reset on this database, delete it" +
                " first: only this one works. It is named Gahyki: and your email, or after the site's host if it is from before" +
                " that naming.",
        )
        prompts.say("Add this to your authenticator app (setup key, time-based):")
        prompts.showQr(enrollment.totpUri)
        prompts.say("  Key: ${setupKeyOf(enrollment.totpUri)}")
        prompts.say("  URI: ${enrollment.totpUri}\n")
        finishTotpEnrollment(enrollment) { retry ->
            prompts.ask(if (retry) "That code is wrong; try again: " else "Enter the 6-digit code from the app: ")
        }
        prompts.say("\nTwo-factor sign-in is on, and you were signed out of every session.")
        prompts.say("Backup codes (each works once; store them offline now, they are not shown again):")
        for (code in enrollment.backupCodes) prompts.say("  $code")
    }

    /** Ends every session of the owner; the password and TOTP stay as they are. */
    fun signOutEverywhere(email: String) {
        store.deleteSessions(requireOwner(email).id)
    }

    fun readSignInRecord(email: String): SignInRecord = store.signInRecord(requireOwner(email).id)

    /**
     * The owner's TOTP secret; if this BETTER_AUTH_SECRET can't read it, the error says what to fix.
     * `fromShell`: the secret came from the shell, which the next run would use again without asking.
     */
    fun ownerTotpSecret(email: String, fromShell: Boolean = false): String {
        val user = requireOwner(email)
        val row = store.twoFactor(user.id)
        if (row == null || user.twoFactorEnabled != true) {
            throw OwnerError("Two-factor sign-in isn't set up for $email. Run npm run owner:create.")
        }
        return try {
            box.decrypt(row.secret)
        } catch (_: Unreadable) {
            throw OwnerError(
                "This BETTER_AUTH_SECRET can't read the TOTP secret, so it isn't the secret used at setup." +
                    "${if (fromShell) " It came from this shell: run unset BETTER_AUTH_SECRET, then run" else " Run"} this again and paste" +
                    " that one (your password manager's copy). If it's lost, follow Recovery in docs/owner-sign-in.md.",
            )
        }
    }

    /** The last TOTP step the owner's setup accepted, as it is in the database now. */
    fun lastAcceptedStep(email: String): Long? = store.twoFactor(requireOwner(email).id)?.lastAcceptedStep

    /** Whether this BETTER_AUTH_SECRET can read the owner's TOTP secret; true if there is none. */
    private fun canReadTotpSecret(email: String): Boolean {
        val row = store.twoFactor(requireOwner(email).id) ?: return true
        return try {
            box.decrypt(row.secret)
            true
        } catch (_: Unreadable) {
            false
        }
    }

    /**
     * The end of owner:create and owner:reset: sets up TOTP, prints the backup codes, then checks
     * that production signs in with the password and the new TOTP secret. With `newSecret`, the
     * check waits until the owner says production runs with it, and the closing lines show that
     * secret again. False if the check didn't pass. The closing lines print however it ends,
     * Ctrl-C at a prompt or at the wait for the next code included.
     */
    fun finishSetup(config: ScriptConfig, password: String, live: LiveCheckOptions, newSecret: NewSecret? = null): Boolean {
        var enrolled = false
        var result: LiveResult? = null
        try {
            enrollTotp(config.ownerEmail, password)
            enrolled = true
            val totpSecret = ownerTotpSecret(config.ownerEmail)
            // No wait for the redeploy when the check can't send anyway.
            result = if (newSecret != null && LiveCheck.cantSend(config.baseUrl, live) == null && !redeployed()) {
                LiveResult.FAILED
            } else {
                LiveCheck.report(config, password, totpSecret, { lastAcceptedStep(config.ownerEmail) }, prompts, live.withNewSecret(newSecret != null))
            }
            return result == LiveResult.PASSED
        } finally {
            if (enrolled && result != LiveResult.PASSED) {
                prompts.say(
                    if (result == LiveResult.OTHER_DATABASE) {
                        "Setup itself finished on this terminal's database. If it is the right one, keep the backup codes above and the" +
                            " new authenticator entry. If it is the wrong one, delete them: they are for that database."
                    } else {
                        "Setup itself finished, so keep the backup codes above and the new authenticator entry."
                    },
                )
            }
            if (newSecret != null) prompts.say(newSecretClosing(newSecret, enrolled, result))
        }
    }

    /** The last words of a run that made a new secret: the secret again, and what to do with it. */
    private fun newSecretClosing(newSecret: NewSecret, enrolled: Boolean, result: LiveResult?): String {
        val shown = "\n\n${newSecret.value}\n\n"
        if (!enrolled) {
            return "\nSetup didn't finish. The new BETTER_AUTH_SECRET:${shown}Save it $SAVE_NEW_SECRET. Once Vercel's redeploy" +
                " with it is Ready, run npm run owner:create to finish, and paste it when it asks.${oldInShell(newSecret)}"
        }
        if (result == LiveResult.OTHER_DATABASE) {
            return "\nThe new BETTER_AUTH_SECRET is for this terminal's database:${shown}If that database is the right one, save the" +
                " secret $SAVE_NEW_SECRET; the next owner script asks for it.${oldInShell(newSecret)} If it is the wrong one," +
                " production now runs with a secret its database can't use: put Vercel's earlier BETTER_AUTH_SECRET back and" +
                " redeploy if you have it and it never leaked, or else run npm run owner:reset against the right database and" +
                " answer yes."
        }
        return "\nThe new BETTER_AUTH_SECRET again:${shown}Save it $SAVE_NEW_SECRET; the next owner script asks for it." +
            "${oldInShell(newSecret)} Once you have stored it and the backup codes, clear this terminal's scrollback."
    }

    /** With a new secret, the live check waits until the owner says production runs with it. */
    private fun redeployed(): Boolean {
        prompts.say(
            "\nPut the new secret in Vercel's BETTER_AUTH_SECRET (Production) and redeploy, if you haven't yet." +
                " The check below needs it there.",
        )
        if (prompts.ask("Type deployed once the deployment is Ready, or press Enter to check later: ") == "deployed") return true
        prompts.say("\nNot confirmed, so nothing was sent. Once production runs with the new secret, run npm run owner:check.")
        return false
    }

    /**
     * owner:check: signs in on the live site with the password and this terminal's setup. False if
     * the check didn't pass.
     */
    fun checkOwner(config: ScriptConfig, live: LiveCheckOptions, secretFromShell: Boolean = false): Boolean {
        val totpSecret = ownerTotpSecret(config.ownerEmail, secretFromShell)
        val password = prompts.ask("Password for ${config.ownerEmail}: ", hidden = true)
        // Checked here first, so a typo doesn't use up a production sign-in.
        if (!isCurrentPassword(requireOwner(config.ownerEmail), password)) throw OwnerError("That isn't the password for ${config.ownerEmail}.")
        return LiveCheck.report(config, password, totpSecret, { lastAcceptedStep(config.ownerEmail) }, prompts, live) == LiveResult.PASSED
    }

    private fun counted(count: Int, one: String, many: String) = if (count == 1) "1 $one" else "$count $many"

    /** What a new secret does beyond the owner's account, before the owner confirms the reset. */
    private fun newSecretWarning(members: Int, premium: Int): String {
        val accounts = buildList {
            if (members > 0) add(counted(members, "member", "members"))
            if (premium > 0) add(counted(premium, "premium account", "premium accounts"))
        }
        val lockedOut = if (accounts.isEmpty()) {
            "No members or premium accounts are registered, so no one else is locked out."
        } else {
            "${accounts.joinToString(" and ")} can't sign in with it either, because their TOTP" +
                " ${if (members + premium == 1) "secret needs" else "secrets need"} the old one: remove them and invite them again" +
                " with the same role (Members in docs/owner-sign-in.md)."
        }
        return "\nWith a new BETTER_AUTH_SECRET, production can't check your new codes until Vercel has it. Once it does, every" +
            " session ends, premium accounts' and members' too. $lockedOut An invitee who already started must open their link again."
    }

    /**
     * owner:reset up to TOTP setup. Nothing is deleted until the secret, the email and the new
     * password pass every check. With `newSecret`, which this setup must use, it prints that secret
     * after the other checks, before the delete. Returns the new password.
     */
    fun resetOwner(config: ScriptConfig, newSecret: NewSecret? = null): String {
        val email = config.ownerEmail
        // The TypeScript backend, a rollback away, would encrypt with BETTER_AUTH_SECRETS instead.
        if (newSecret != null && (newSecret.value != secret || !env["BETTER_AUTH_SECRETS"].isNullOrEmpty())) {
            throw OwnerError("Better Auth would use BETTER_AUTH_SECRETS from this shell, not the new secret. Unset it; nothing changed.")
        }
        if (store.owners(2).size > 1) throw OwnerError("More than one account has the owner role; nothing changed.")
        if (newSecret == null && !canReadTotpSecret(email)) throw OwnerError(UNREADABLE_SECRET_STOP)
        val record = readSignInRecord(email)
        prompts.say("Sign-in record (save it: the reset deletes it):\n${record.toJson()}")
        // The host only: the URL carries the database password.
        prompts.say("\nDatabase: ${hostOf(config.databaseUrl)}")
        if (newSecret != null) prompts.say(newSecretWarning(store.countRole(Role.MEMBER), store.countRole(Role.PREMIUM)))
        if (prompts.ask("Type $email to delete the account and set it up again: ") != email) throw OwnerError("Not confirmed; nothing changed.")
        val password = prompts.askNewPassword("New password for $email")
        checkNewPassword(password)
        val owner = requireOwner(email)
        if (isCurrentPassword(owner, password)) throw OwnerError("That is the current password; choose a new one. Nothing changed.")
        if (newSecret != null) {
            prompts.say(
                "\nThe new BETTER_AUTH_SECRET (nothing saves it; it shows again at the end):\n\n${newSecret.value}\n\n" +
                    "Save it in your password manager now.",
            )
        }
        // After the last question, so the record shown last is the one deleted.
        val latest = readSignInRecord(email)
        if (latest != record) prompts.say("The record changed while you typed; save this one too:\n${latest.toJson()}")
        if (newSecret == null) {
            prompts.say(
                "Deleting the account. If this stops before it prints the backup codes, run npm run owner:create to finish." +
                    " If that fails, run npm run owner:reset again with another new password.",
            )
        } else {
            prompts.say(
                "\nNow set the new secret as Vercel's BETTER_AUTH_SECRET (Production) and redeploy; this reset waits for that" +
                    " before it checks the live site.",
            )
            prompts.say(
                "\nDeleting the account. If this stops before it prints the backup codes, run npm run owner:create once Vercel's" +
                    " redeploy with the new secret is Ready, and paste the new secret when it asks. If that fails, run npm run" +
                    " owner:reset again with another new password, answer no, and paste the new secret.${oldInShell(newSecret)}",
            )
        }
        store.replaceOwner(owner.id, email, hasher.hash(password), clock.instant())
        return password
    }

    companion object {
        /** The otpauth URI's `secret`, the setup key the app asks for. */
        fun setupKeyOf(uri: String): String? =
            URI(uri).rawQuery?.split('&')?.firstOrNull { it.startsWith("secret=") }?.removePrefix("secret=")?.ifEmpty { null }
    }
}
