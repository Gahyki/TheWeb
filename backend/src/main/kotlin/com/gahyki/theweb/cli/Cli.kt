package com.gahyki.theweb.cli

import com.gahyki.theweb.config.AuthSettings
import com.gahyki.theweb.config.DatabaseUrl
import com.gahyki.theweb.config.SettingError
import com.gahyki.theweb.db.Db
import com.gahyki.theweb.db.Migration
import com.gahyki.theweb.db.Migrations
import com.gahyki.theweb.db.Migrator
import com.gahyki.theweb.db.Pools
import com.gahyki.theweb.invites.InviteBook
import com.gahyki.theweb.invites.OwnerError
import com.gahyki.theweb.registration.InviteStore
import java.io.PrintStream
import java.sql.Connection
import java.time.Clock
import kotlin.system.exitProcess

/** The owner commands: `theweb <command> [arguments]`, run by backend/bin/theweb. */
fun main(args: Array<String>) {
    val terminal = ConsoleTerminal.system()
    terminal.stopOnCtrlC()
    val code = Cli(System.getenv(), terminal).run(args.toList())
    System.out.flush()
    exitProcess(code)
}

/** Plain Kotlin with its parts passed in: no Spring context and no web server. */
class Cli(
    private val env: Map<String, String>,
    private val prompts: Prompts,
    private val clock: Clock = Clock.systemUTC(),
    private val connect: (DatabaseUrl, Boolean) -> Connection = { url, simple -> Pools.connect(url, simpleQueries = simple) },
    private val inviteBook: (Db, Clock) -> InviteBook = InviteStore::open,
    private val live: LiveCheckOptions = LiveCheckOptions(sleep = prompts::pause, env = env),
    private val migrations: () -> List<Migration> = Migrations::bundled,
    private val err: PrintStream = System.err,
) {
    /** Runs a command and returns its exit code; a stop prints its message alone, anything else its stack. */
    fun run(args: List<String>): Int = try {
        dispatch(args.firstOrNull(), args.drop(1))
    } catch (_: Stopped) {
        err.println("Stopped.")
        1
    } catch (error: OwnerError) {
        err.println("Error: ${error.message}")
        1
    } catch (error: SettingError) {
        err.println("Error: ${error.message}")
        1
    } catch (error: Throwable) {
        error.printStackTrace(err)
        1
    }

    private fun dispatch(command: String?, args: List<String>): Int {
        if (command in NO_ARGUMENTS && args.isNotEmpty()) {
            err.println("Usage: npm run $command")
            return 1
        }
        // Off a terminal these would stop at their first question, after reading the settings and the database.
        if (command in ASKING && !prompts.interactive) throw OwnerError(ConsoleTerminal.TERMINAL_STOP)
        if (command in PRINTS_SECRET && !prompts.interactive) throw OwnerError(SECRET_STOP)
        return when (command) {
            "db:migrate" -> migrate()
            "settings:check" -> SettingsCheck(env, prompts, { connect(it, false) }, clock, migrations()).run()
            "owner:create" -> withScript(OwnerSource.ASK) { script, setup ->
                val password = setup.createOwnerIfMissing(script.config.ownerEmail, script.fromShell.ownerEmail)
                if (setup.finishSetup(script.config, password, live)) 0 else 1
            }
            "owner:check" -> withScript(OwnerSource.DATABASE) { script, setup ->
                if (setup.checkOwner(script.config, live, script.fromShell.secret)) 0 else 1
            }
            "owner:reset" -> reset()
            "owner:sign-out" -> withScript(OwnerSource.DATABASE) { script, setup ->
                setup.signOutEverywhere(script.config.ownerEmail)
                prompts.say("Signed ${script.config.ownerEmail} out of every session.")
                0
            }
            "owner:invite" -> invite(args)
            "owner:role" -> role(args)
            "oidc:key" -> OidcKeyCommand.run(prompts::say)
            "oidc:client" -> oidcClient(args)
            else -> {
                err.println("Usage: theweb <serve|health|${COMMANDS.joinToString("|")}> [arguments]")
                2
            }
        }
    }

    private fun scriptSettings() = ScriptSettings(env, prompts) { connect(it, false) }

    private fun setupOf(script: OpenedScript) =
        OwnerSetup(OwnerStore(script.database.db), prompts, script.config.secret, clock, env)

    private fun withScript(owner: OwnerSource, secret: ((String?) -> String?)? = null, work: (OpenedScript, OwnerSetup) -> Int): Int =
        scriptSettings().open(owner, secret).use { script -> work(script, setupOf(script)) }

    /** Applies the .sql files in db/migrations in name order, each in its own transaction, once. */
    private fun migrate(): Int {
        val url = scriptSettings().databaseUrl() ?: throw OwnerError("Set DATABASE_URL_UNPOOLED (or DATABASE_URL).")
        connect(AuthSettings.parseDatabaseUrl(url), true).use { connection ->
            Migrator(connection).migrate(migrations()) { name -> prompts.say("Applied $name.") }
        }
        prompts.say("Database is up to date.")
        return 0
    }

    private fun reset(): Int {
        var newSecret: NewSecret? = null
        val chosen = { shell: String? ->
            val choice = chooseResetSecret(prompts, shell)
            if (choice.made && choice.secret != null) newSecret = NewSecret(choice.secret, shell != null)
            choice.secret
        }
        return withScript(OwnerSource.DATABASE, chosen) { script, setup ->
            val password = setup.resetOwner(script.config, newSecret)
            if (setup.finishSetup(script.config, password, live, newSecret)) 0 else 1
        }
    }

    private fun invite(args: List<String>): Int {
        val command = InviteCommand.parse(args)
        if (command == null) {
            prompts.say(InviteCommand.USAGE)
            return 1
        }
        return withScript(OwnerSource.DATABASE) { script, setup ->
            setup.requireOwner(script.config.ownerEmail)
            val book = inviteBook(script.database.db, clock)
            InviteCommand.run(command, book, script.config.baseUrl, script.config.ownerEmail, clock.instant(), prompts::say)
        }
    }

    private fun role(args: List<String>): Int {
        val command = RoleCommand.parse(args)
        if (command == null) {
            prompts.say(RoleCommand.USAGE)
            return 1
        }
        return withScript(OwnerSource.DATABASE) { script, setup ->
            RoleCommand.run(command, setup, OwnerStore(script.database.db), script.config.ownerEmail, clock.instant(), prompts::say)
        }
    }

    private fun oidcClient(args: List<String>): Int {
        val command = OidcClientCommand.parse(args)
        if (command == null) {
            prompts.say(OidcClientCommand.USAGE)
            return 1
        }
        return OidcClientCommand.run(command, prompts::say)
    }

    companion object {
        val COMMANDS = listOf(
            "db:migrate", "settings:check", "owner:create", "owner:reset", "owner:check", "owner:sign-out", "owner:invite", "owner:role",
            "oidc:key", "oidc:client",
        )
        private val NO_ARGUMENTS = COMMANDS - setOf("owner:invite", "owner:role", "oidc:client")

        /** The commands that always ask: a password, a code, or the host to send them to. */
        private val ASKING = setOf("owner:create", "owner:reset", "owner:check")

        /** The commands that print a new secret, which only a screen may show. */
        private val PRINTS_SECRET = setOf("oidc:key", "oidc:client")

        const val SECRET_STOP = "Run this on a terminal, with neither its input nor its output piped or redirected: it prints a secret, which belongs in Vercel, not in a file or a log."
    }
}
