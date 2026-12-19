package com.gahyki.theweb.cli

import com.gahyki.theweb.config.AuthSettings
import com.gahyki.theweb.config.DatabaseUrl
import com.gahyki.theweb.config.SettingsReader
import com.gahyki.theweb.config.Verdict
import com.gahyki.theweb.crypto.SecretBox
import com.gahyki.theweb.db.Migration
import com.gahyki.theweb.db.MigrationCheck
import com.gahyki.theweb.invites.OwnerError
import com.gahyki.theweb.json.JsonObject
import com.gahyki.theweb.json.JsonString
import com.gahyki.theweb.json.StrictJson
import com.gahyki.theweb.validation.Email
import com.gahyki.theweb.validation.jsTrim
import java.sql.Connection
import java.sql.SQLException
import java.sql.Timestamp
import java.time.Clock

/**
 * settings:check (cutover step 3): the server's own rules over this shell's settings, names and
 * verdicts only, then read-only checks of the stored data that Kotlin refuses and TypeScript took.
 */
class SettingsCheck(
    private val env: Map<String, String>,
    private val prompts: Prompts,
    private val connect: (DatabaseUrl) -> Connection,
    private val clock: Clock,
    private val migrations: List<Migration>,
) {
    data class StoredCounts(
        val ledger: Boolean,
        val unapplied: List<String>,
        val missingColumns: List<String>,
        val envelopeSecrets: Int,
        val envelopeBackupCodes: Int,
        val envelopeInviteSetups: Int,
        val accountEmails: Int,
        val inviteEmails: Int,
    ) {
        val envelopes: Int get() = envelopeSecrets + envelopeBackupCodes + envelopeInviteSetups
    }

    fun run(): Int {
        val values = HashMap(env)
        // The two values Vercel won't show again may be typed, hidden, as the owner scripts take them.
        if (prompts.interactive && AuthSettings.NAMES.any { !env[it].isNullOrEmpty() }) {
            if (env["BETTER_AUTH_SECRET"].isNullOrEmpty()) values["BETTER_AUTH_SECRET"] = prompts.ask(PASTE_SECRET, hidden = true).jsTrim()
            if (env["DATABASE_URL"].isNullOrEmpty()) values["DATABASE_URL"] = prompts.ask(PASTE_DATABASE_URL, hidden = true).jsTrim()
        }
        val reading = SettingsReader.read(values, clock)
        prompts.say("Settings, by the server's rules (names and verdicts only):")
        for (verdict in reading.verdicts) prompts.say("  ${line(verdict)}")
        val refused = reading.verdicts.count { it.state == Verdict.State.REFUSED }

        val signIn = AuthSettings.NAMES.map { name -> reading.verdicts.first { it.name == name } }
        val counts = if (signIn.all { it.state == Verdict.State.OK }) {
            try {
                connect(AuthSettings.parseDatabaseUrl(values["DATABASE_URL"]!!)).use { stored(it) }
            } catch (error: SQLException) {
                throw failed(error)
            }
        } else {
            null
        }
        if (counts != null) {
            prompts.say("\nStored data (read only):")
            prompts.say(
                when {
                    !counts.ledger -> "  Migrations: no ledger yet; run npm run db:migrate."
                    counts.unapplied.isEmpty() -> "  Migrations: all applied."
                    else -> "  Migrations not applied yet: ${counts.unapplied.joinToString(", ")}."
                },
            )
            if (counts.missingColumns.isNotEmpty()) prompts.say("  Columns missing: ${counts.missingColumns.joinToString(", ")}.")
            prompts.say("  Values in the BETTER_AUTH_SECRETS form (${SecretBox.ENVELOPE}), which must be 0:")
            prompts.say("    twoFactor secrets: ${counts.envelopeSecrets}")
            prompts.say("    twoFactor backup codes: ${counts.envelopeBackupCodes}")
            prompts.say("    open invite setups: ${counts.envelopeInviteSetups}")
            prompts.say("  Emails that fail the account email rule (reported, not refused):")
            prompts.say("    accounts: ${counts.accountEmails}")
            prompts.say("    open invites: ${counts.inviteEmails}")
        } else {
            prompts.say("\nStored data: not checked, since the sign-in settings aren't all set and ok.")
        }

        // Production always has sign-in on, so a run that read no stored data can't pass.
        val problems = buildList {
            if (refused > 0) add(if (refused == 1) "1 setting is refused" else "$refused settings are refused")
            if (counts == null) {
                add("the stored data wasn't checked")
            } else {
                if (!counts.ledger) add("the database has no migration ledger")
                if (counts.missingColumns.isNotEmpty()) add("the database lacks ${counts.missingColumns.size} of Better Auth's columns")
                if (counts.ledger && counts.unapplied.isNotEmpty()) add("migrations not applied: ${counts.unapplied.joinToString(", ")}")
                val envelopes = counts.envelopes
                if (envelopes > 0) add(if (envelopes == 1) "1 stored value is in the BETTER_AUTH_SECRETS form" else "$envelopes stored values are in the BETTER_AUTH_SECRETS form")
            }
        }
        if (problems.isEmpty()) {
            prompts.say("\nNothing is refused.")
            return 0
        }
        prompts.say("\nNot ready: ${problems.joinToString("; ")}.")
        return 1
    }

    private fun line(verdict: Verdict): String = when (verdict.state) {
        Verdict.State.OK -> "${verdict.name}: ok"
        Verdict.State.UNSET -> "${verdict.name}: unset"
        Verdict.State.REFUSED -> "${verdict.name}: refused (${effect(verdict.effect)}): ${verdict.reason}"
    }

    private fun effect(effect: Verdict.Effect?): String = when (effect) {
        Verdict.Effect.SIGN_IN_OFF -> "turns sign-in off"
        Verdict.Effect.OIDC_OFF -> "turns OpenID Connect off"
        Verdict.Effect.STOPS_START, null -> "stops the start"
    }

    /** One read-only transaction; it writes nothing and ends with a rollback. */
    fun stored(connection: Connection): StoredCounts {
        connection.autoCommit = false
        try {
            connection.createStatement().use { it.execute("set transaction read only") }
            fun exists(table: String): Boolean = connection.prepareStatement("select to_regclass(?) is not null").use { statement ->
                statement.setString(1, "\"$table\"")
                statement.executeQuery().use { rows -> rows.next() && rows.getBoolean(1) }
            }
            fun count(sql: String, vararg params: String): Int = connection.prepareStatement(sql).use { statement ->
                params.forEachIndexed { index, value -> statement.setString(index + 1, value) }
                statement.executeQuery().use { rows -> if (rows.next()) rows.getInt(1) else 0 }
            }
            fun texts(sql: String, vararg params: Any): List<String> = connection.prepareStatement(sql).use { statement ->
                params.forEachIndexed { index, value -> statement.setObject(index + 1, value) }
                statement.executeQuery().use { rows -> buildList { while (rows.next()) rows.getString(1)?.let(::add) } }
            }
            val ledger = exists("schemaMigration")
            val unapplied = if (ledger) MigrationCheck.unapplied(connection, migrations) else migrations.map { it.name }
            val missing = MigrationCheck.missingColumns(connection)
            val envelope = SecretBox.ENVELOPE
            val twoFactor = exists("twoFactor")
            val secrets = if (twoFactor) count("""select count(*) from "twoFactor" where left("secret", 4) = ?""", envelope) else 0
            val codes = if (twoFactor) count("""select count(*) from "twoFactor" where left("backupCodes", 4) = ?""", envelope) else 0
            val accountEmails = if (exists("user")) texts("""select "email" from "user"""").count { !Email.isAccountEmail(it) } else 0
            var setups = 0
            var inviteEmails = 0
            if (exists("verification")) {
                val now = Timestamp.from(clock.instant())
                for (value in texts("""select "value" from "verification" where starts_with("value", ?) and "expiresAt" > ?""", INVITE_PREFIX, now)) {
                    val invite = try {
                        StrictJson.parse(value) as? JsonObject
                    } catch (_: RuntimeException) {
                        null
                    } ?: continue
                    val setup = invite["setup"] as? JsonObject
                    if (listOf("secret", "backupCodes").any { (setup?.get(it) as? JsonString)?.value?.startsWith(envelope) == true }) setups++
                    val email = (invite["email"] as? JsonString)?.value
                    if (email == null || !Email.isAccountEmail(email)) inviteEmails++
                }
            }
            return StoredCounts(ledger, unapplied, missing, secrets, codes, setups, accountEmails, inviteEmails)
        } catch (error: SQLException) {
            throw failed(error)
        } finally {
            try {
                connection.rollback()
            } catch (_: SQLException) {
            }
        }
    }

    /** A fixed reason and the SQLState: pgjdbc's own words can name DATABASE_URL's user, host and port. */
    private fun failed(error: SQLException): OwnerError {
        val state = error.sqlState?.takeIf { SQL_STATE.matches(it) }
        val reason = when (state?.take(2)) {
            "08" -> "it couldn't connect"
            "28" -> "the database refused the user or password"
            "3D" -> "there is no such database"
            else -> "a database error"
        }
        return OwnerError("The database check failed: $reason (SQLState ${state ?: "unknown"}). Check DATABASE_URL.")
    }

    companion object {
        const val PASTE_DATABASE_URL = "Paste DATABASE_URL (hidden): "
        const val INVITE_PREFIX = "{\"kind\":\"invite\","

        private val SQL_STATE = Regex("[0-9A-Z]{5}")
    }
}
