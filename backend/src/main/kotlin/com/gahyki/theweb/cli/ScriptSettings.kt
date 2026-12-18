package com.gahyki.theweb.cli

import com.gahyki.theweb.config.AuthSettings
import com.gahyki.theweb.config.DatabaseUrl
import com.gahyki.theweb.config.SettingError
import com.gahyki.theweb.config.SettingsReader
import com.gahyki.theweb.crypto.Hex
import com.gahyki.theweb.db.Db
import com.gahyki.theweb.db.MigrationCheck
import com.gahyki.theweb.db.Migrations
import com.gahyki.theweb.invites.OwnerError
import com.gahyki.theweb.validation.jsTrim
import org.springframework.jdbc.core.simple.JdbcClient
import org.springframework.jdbc.datasource.DataSourceTransactionManager
import org.springframework.jdbc.datasource.SingleConnectionDataSource
import org.springframework.transaction.TransactionDefinition
import org.springframework.transaction.support.TransactionTemplate
import java.net.URI
import java.security.SecureRandom
import java.sql.Connection
import java.util.Locale

const val DEFAULT_SITE = "https://app.gahyki.com"
const val URL_PROMPT = "BETTER_AUTH_URL (press Enter for $DEFAULT_SITE): "
const val DATABASE_PROMPT = "Paste the direct (unpooled) database URL (hidden): "
const val PASTE_SECRET = "Paste BETTER_AUTH_SECRET (hidden): "
const val PASTE_OR_KEEP_SECRET = "Paste BETTER_AUTH_SECRET, or press Enter to use the one in this shell (hidden): "
const val YES_NO = "Make a new BETTER_AUTH_SECRET? (yes/no): "
const val SET_ALL = "Set BETTER_AUTH_URL, BETTER_AUTH_SECRET, DATABASE_URL and AUTH_OWNER_EMAIL."

/** A setting from the shell; empty counts as unset, as it did. A value that lost a character is refused. */
fun Map<String, String>.setting(name: String): String? = this[name]?.ifEmpty { null }?.also { checkDecoded(name, it) }

/** The JDK reads the environment and the terminal in the locale's charset; U+FFFD means a byte didn't decode. */
fun checkDecoded(name: String, value: String) {
    if ('\ufffd' in value) throw SettingError(SettingsReader.garbledReason(name))
}

/** A new BETTER_AUTH_SECRET: 32 random bytes in hex, as `openssl rand -hex 32` makes; a double-click selects all of it. */
fun makeSecret(random: SecureRandom = SecureRandom()): String = Hex.encode(ByteArray(32).also(random::nextBytes))

/** The host and port of a database URL as typed: never its user or password. */
fun hostOf(databaseUrl: String): String {
    val uri = URI(databaseUrl)
    return uri.host + if (uri.port == -1) "" else ":${uri.port}"
}

/** The settings a script runs with. */
class ScriptConfig(
    /** BETTER_AUTH_URL's origin. */
    val baseUrl: String,
    val secret: String,
    /** The URL as given, for its host only. */
    val databaseUrl: String,
    val database: DatabaseUrl,
    val ownerEmail: String,
) {
    override fun toString(): String = "ScriptConfig(baseUrl=$baseUrl)"
}

/** Whether the owner's email and the secret came from the shell. */
data class FromShell(val ownerEmail: Boolean, val secret: Boolean)

enum class OwnerSource { ASK, DATABASE }

/** One database connection for a script, with transactions at READ COMMITTED. */
class ScriptDb(private val connection: Connection) : AutoCloseable {
    private val source = SingleConnectionDataSource(connection, true)
    val db: Db = Db(
        JdbcClient.create(source),
        TransactionTemplate(DataSourceTransactionManager(source)).apply { isolationLevel = TransactionDefinition.ISOLATION_READ_COMMITTED },
    )

    /** Stops unless the database has every migration this build has. */
    fun checkMigrated() {
        MigrationCheck.problem(connection, Migrations.bundled())?.let { throw OwnerError(it) }
    }

    override fun close() {
        connection.close()
    }
}

class OpenedScript(val config: ScriptConfig, val database: ScriptDb, val fromShell: FromShell) : AutoCloseable {
    override fun close() = database.close()
}

/**
 * The settings and database for an owner script. Values exported in the shell are used without
 * asking; off a terminal, a missing one is an error.
 */
class ScriptSettings(
    private val env: Map<String, String>,
    private val prompts: Prompts,
    private val connect: (DatabaseUrl) -> Connection,
) {
    /** The direct database URL: DATABASE_URL_UNPOOLED or DATABASE_URL from the shell, else pasted on a terminal. */
    fun databaseUrl(): String? {
        val shell = env.setting("DATABASE_URL_UNPOOLED") ?: env.setting("DATABASE_URL")
        if (shell != null || !prompts.interactive) return shell
        val pasted = prompts.ask(DATABASE_PROMPT, hidden = true).jsTrim()
        checkDecoded("DATABASE_URL", pasted)
        AuthSettings.parseDatabaseUrl(pasted)
        return pasted
    }

    /**
     * `owner` says where the owner's email comes from when AUTH_OWNER_EMAIL is unset. `secret`
     * (owner:reset) decides BETTER_AUTH_SECRET from the shell's, before any other question; it runs
     * only on a terminal, since owner:reset never runs off one.
     */
    fun open(owner: OwnerSource, secret: ((String?) -> String?)? = null): OpenedScript {
        var opened: ScriptDb? = null
        val openOnce = { url: DatabaseUrl -> opened ?: ScriptDb(connect(url)).also { opened = it; it.checkMigrated() } }
        try {
            val settings = if (prompts.interactive) askSettings(owner, secret, openOnce) else shellSettings()
            val config = parse(settings)
            val database = openOnce(config.database)
            val shellSecret = env.setting("BETTER_AUTH_SECRET")
            val fromShell = FromShell(env.setting("AUTH_OWNER_EMAIL") != null, shellSecret != null && settings["BETTER_AUTH_SECRET"] == shellSecret)
            return OpenedScript(config, database, fromShell)
        } catch (error: Throwable) {
            opened?.close()
            throw error
        }
    }

    /** All four or none, as the server reads them; then each is checked in the server's order. */
    private fun parse(settings: Map<String, String?>): ScriptConfig {
        val names = AuthSettings.NAMES
        if (names.all { settings[it].isNullOrEmpty() }) throw OwnerError(SET_ALL)
        val missing = names.filter { settings[it].isNullOrEmpty() }
        if (missing.isNotEmpty()) throw OwnerError("Missing ${missing.joinToString(", ")}.")
        for (name in names) checkDecoded(name, settings[name]!!)
        val baseUrl = AuthSettings.parseBaseUrl(settings["BETTER_AUTH_URL"]!!)
        val secret = AuthSettings.parseSecret(settings["BETTER_AUTH_SECRET"]!!)
        val databaseUrl = settings["DATABASE_URL"]!!
        val database = AuthSettings.parseDatabaseUrl(databaseUrl)
        val ownerEmail = AuthSettings.parseOwnerEmail(settings["AUTH_OWNER_EMAIL"]!!)
        return ScriptConfig(baseUrl, secret, databaseUrl, database, ownerEmail)
    }

    /** The values exported in the shell, checked before any question. */
    private fun checkExported(secret: ((String?) -> String?)?) {
        env.setting("BETTER_AUTH_URL")?.let(AuthSettings::parseBaseUrl)
        (env.setting("DATABASE_URL_UNPOOLED") ?: env.setting("DATABASE_URL"))?.let { AuthSettings.parseDatabaseUrl(it) }
        env.setting("AUTH_OWNER_EMAIL")?.let(AuthSettings::parseOwnerEmail)
        // owner:reset's yes doesn't use it; its secret is checked once chosen.
        if (secret == null) env.setting("BETTER_AUTH_SECRET")?.let(AuthSettings::parseSecret)
    }

    /** Off a terminal: the shell's settings alone. */
    private fun shellSettings(): Map<String, String?> = mapOf(
        "BETTER_AUTH_URL" to env.setting("BETTER_AUTH_URL"),
        "BETTER_AUTH_SECRET" to env.setting("BETTER_AUTH_SECRET"),
        "DATABASE_URL" to databaseUrl(),
        "AUTH_OWNER_EMAIL" to env.setting("AUTH_OWNER_EMAIL"),
    )

    /**
     * On a terminal: checks the exported settings before any question, then asks for the others in
     * this order: BETTER_AUTH_URL, the database URL, the owner's email, BETTER_AUTH_SECRET. A
     * `secret` callback (owner:reset) runs before them.
     */
    private fun askSettings(owner: OwnerSource, secret: ((String?) -> String?)?, open: (DatabaseUrl) -> ScriptDb): MutableMap<String, String?> {
        checkExported(secret)
        val settings = mutableMapOf<String, String?>(
            "BETTER_AUTH_URL" to env.setting("BETTER_AUTH_URL"),
            "BETTER_AUTH_SECRET" to
                if (secret != null) AuthSettings.parseSecret(secret(env.setting("BETTER_AUTH_SECRET")).orEmpty()) else env.setting("BETTER_AUTH_SECRET"),
            "AUTH_OWNER_EMAIL" to env.setting("AUTH_OWNER_EMAIL"),
        )
        if (settings["BETTER_AUTH_URL"] == null) {
            val typed = prompts.ask(URL_PROMPT).ifEmpty { DEFAULT_SITE }
            checkDecoded("BETTER_AUTH_URL", typed)
            AuthSettings.parseBaseUrl(typed)
            settings["BETTER_AUTH_URL"] = typed
        }
        // One direct URL serves as both.
        settings["DATABASE_URL"] = databaseUrl()
        if (settings["AUTH_OWNER_EMAIL"] == null && owner == OwnerSource.ASK) {
            val typed = prompts.ask("Owner email: ")
            checkDecoded("AUTH_OWNER_EMAIL", typed)
            settings["AUTH_OWNER_EMAIL"] = AuthSettings.parseOwnerEmail(typed)
        }
        if (settings["AUTH_OWNER_EMAIL"] == null) {
            val database = open(AuthSettings.parseDatabaseUrl(settings["DATABASE_URL"]!!))
            val email = OwnerStore(database.db).ownerEmail()
            prompts.say("Owner: $email")
            settings["AUTH_OWNER_EMAIL"] = email
        }
        if (settings["BETTER_AUTH_SECRET"] == null) {
            settings["BETTER_AUTH_SECRET"] = prompts.ask(PASTE_SECRET, hidden = true).jsTrim()
        }
        return settings
    }
}

/** owner:reset's first question: whether to make a new BETTER_AUTH_SECRET. Asks again until the answer is yes or no. */
fun wantsNewSecret(prompts: Prompts): Boolean {
    while (true) {
        when (prompts.ask(YES_NO).jsTrim().lowercase(Locale.ROOT)) {
            "yes", "y" -> return true
            "no", "n" -> return false
        }
    }
}

/** owner:reset's secret: a new one, or for "no" the one pasted, where Enter keeps the shell's. */
data class ResetSecret(val secret: String?, val made: Boolean)

fun chooseResetSecret(prompts: Prompts, shell: String?): ResetSecret {
    if (wantsNewSecret(prompts)) return ResetSecret(makeSecret(), true)
    val pasted = prompts.ask(if (shell != null) PASTE_OR_KEEP_SECRET else PASTE_SECRET, hidden = true).jsTrim()
    checkDecoded("BETTER_AUTH_SECRET", pasted)
    return ResetSecret(pasted.ifEmpty { shell }, false)
}
