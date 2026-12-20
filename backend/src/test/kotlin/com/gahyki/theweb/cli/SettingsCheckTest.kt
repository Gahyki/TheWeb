package com.gahyki.theweb.cli

import com.gahyki.theweb.config.SettingsReader
import com.gahyki.theweb.crypto.SecretBox
import com.gahyki.theweb.db.toTimestamp
import com.gahyki.theweb.support.TestKeys
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import java.time.Duration

class SettingsCheckTest {
    private lateinit var site: CliSite

    @BeforeEach
    fun start() {
        site = CliSite()
        // A ledger as db:migrate leaves it; the cutover migrates before this check.
        site.database.jdbc.sql(com.gahyki.theweb.db.Migrator.LEDGER).update()
        for (migration in com.gahyki.theweb.support.Repo.migrations) {
            site.database.jdbc.sql("""insert into "schemaMigration" ("name") values (?)""").param(migration.name).update()
        }
    }

    @AfterEach
    fun stop() = site.close()

    /** Every variable the server reads, each set to a value no line should print. */
    private fun production(): Map<String, String> = mapOf(
        "HOST" to "127.0.0.1",
        "PORT" to "48213",
        "TRUST_PROXY_HOPS" to "1",
        "VERCEL" to "vercel-marker-7731",
        "ALLOWED_HOSTS" to "app.gahyki.com,www.gahyki.com",
        "APP_ORIGIN" to "https://www.gahyki.com",
        "CONTACT_RATE_LIMIT" to "17",
        "CONTACT_RATE_LIMIT_WINDOW_MS" to "900017",
        "PROFILE_BIRTH_YEAR" to "1987",
        "PROFILE_BIRTH_MONTH" to "11",
        "PROFILE_TIME_ZONE" to "America/Vancouver",
        "GITHUB_USERNAME" to "Gahyki-test-user",
        "GITHUB_TOKEN" to "github_pat_not_real_0123456789",
        "SMTP_HOST" to "smtp.mail-host.example",
        "SMTP_PORT" to "2587",
        "SMTP_SECURE" to "false",
        "SMTP_USER" to "smtp-user-name-4410",
        "SMTP_PASSWORD" to "smtp-password-not-real-9921",
        "CONTACT_FROM" to "from-address@mail-host.example",
        "CONTACT_TO" to "to-address@mail-host.example",
        "ALERT_TO" to "alert-address@mail-host.example",
        "BETTER_AUTH_URL" to "https://app.gahyki.com",
        "BETTER_AUTH_SECRET" to site.secret,
        "DATABASE_URL" to site.database.url,
        "AUTH_OWNER_EMAIL" to OWNER_EMAIL,
    ) + TestKeys.env("https://archive.example", "archive")

    private fun run(env: Map<String, String>, prompts: Typed = Typed(interactive = false)) = runCli(site, listOf("settings:check"), env, prompts)

    private fun shownNoValue(run: Run, env: Map<String, String>) {
        val shown = run.said.joinToString("\n") + run.stderr
        for ((name, value) in env) {
            if (value.length >= 4 && value !in setOf("true", "false")) assertThat(shown).describedAs(name).doesNotContain(value)
        }
        assertThat(shown).doesNotContain(java.net.URI(site.database.url).userInfo)
    }

    @Test
    fun `prints every variable's name and verdict, never a value, and reads the stored data when sign-in is set`() {
        val env = production()
        val run = run(env)
        assertThat(run.code).withFailMessage(run.said.joinToString("\n") + run.stderr).isZero()
        assertThat(run.said[0]).isEqualTo("Settings, by the server's rules (names and verdicts only):")
        val verdicts = run.said.drop(1).takeWhile { it.startsWith("  ") }
        assertThat(verdicts.map { it.trim().substringBefore(':') }).isEqualTo(SettingsReader.NAMES)
        assertThat(verdicts).contains("  API_PORT: unset", "  BETTER_AUTH_SECRETS: unset", "  SMTP_PASSWORD: ok", "  DATABASE_URL: ok")
        assertThat(run.said).contains(
            "\nStored data (read only):",
            "  Migrations: all applied.",
            "    twoFactor secrets: 0",
            "    twoFactor backup codes: 0",
            "    open invite setups: 0",
            "    accounts: 0",
            "    open invites: 0",
        )
        assertThat(run.said.last()).isEqualTo("\nNothing is refused.")
        shownNoValue(run, env)
    }

    @Test
    fun `a refused setting says whether it turns sign-in off or stops the start, and exits 1, still with no value`() {
        val env = production() + mapOf(
            "CONTACT_RATE_LIMIT" to "0x10",
            "PROFILE_TIME_ZONE" to "america/vancouver",
            "BETTER_AUTH_SECRETS" to "1:secrets-value-not-real-0123456789abcdef",
            "SMTP_PASSWORD" to "pässword-with-\ufffd-in-it",
        )
        val run = run(env)
        assertThat(run.code).isEqualTo(1)
        assertThat(run.said).contains(
            "  CONTACT_RATE_LIMIT: refused (stops the start): CONTACT_RATE_LIMIT must be an integer greater than or equal to 1.",
            "  PROFILE_TIME_ZONE: refused (stops the start): PROFILE_TIME_ZONE must be a time zone ID such as America/Vancouver.",
            "  BETTER_AUTH_SECRETS: refused (turns sign-in off): BETTER_AUTH_SECRETS is set; unset it. Sign-in uses only BETTER_AUTH_SECRET and BETTER_AUTH_URL.",
            "  SMTP_PASSWORD: refused (stops the start): SMTP_PASSWORD holds U+FFFD, a character that didn't decode; run with a UTF-8 locale (LANG=C.UTF-8).",
        )
        assertThat(run.said.last()).isEqualTo("\nNot ready: 4 settings are refused.")
        shownNoValue(run, env)
        // A bad sign-in setting skips the stored data: there is no database to trust yet.
        val badUrl = run(production() + ("DATABASE_URL" to "postgres://u:database-password-77@db.example.com/site"))
        assertThat(badUrl.code).isEqualTo(1)
        assertThat(badUrl.said).contains(
            "  DATABASE_URL: refused (turns sign-in off): DATABASE_URL must set sslmode=verify-full (or require) for a remote database.",
            "\nStored data: not checked, since the sign-in settings aren't all set and ok.",
        )
        assertThat(badUrl.said.joinToString("\n")).doesNotContain("database-password-77")
    }

    @Test
    fun `a bad OpenID Connect setting says it turns OpenID Connect off, and exits 1 with no value`() {
        val env = production() + ("OIDC_CLIENTS" to "[]")
        val run = run(env)
        assertThat(run.code).isEqualTo(1)
        assertThat(run.said).contains(
            "  OIDC_SIGNING_KEY: ok",
            "  OIDC_CLIENTS: refused (turns OpenID Connect off): OIDC_CLIENTS must be a JSON array of 1 to 10 objects, each with exactly id, redirectUris and secretSha256.",
        )
        assertThat(run.said.last()).isEqualTo("\nNot ready: 1 setting is refused.")
        shownNoValue(run, env)
        val missing = run(production() - "OIDC_SIGNING_KEY")
        assertThat(missing.said).contains("  OIDC_SIGNING_KEY: refused (turns OpenID Connect off): Missing OIDC_SIGNING_KEY.", "  OIDC_CLIENTS: ok")
        assertThat(missing.code).isEqualTo(1)
        val unset = run(production() - "OIDC_SIGNING_KEY" - "OIDC_CLIENTS")
        assertThat(unset.said).contains("  OIDC_SIGNING_KEY: unset", "  OIDC_CLIENTS: unset")
        assertThat(unset.code).isZero()
    }

    @Test
    fun `an OpenID Connect setting exported empty or as only whitespace shows as unset, exactly as one not exported, never as ok`() {
        val unset = run(production() - "OIDC_SIGNING_KEY" - "OIDC_CLIENTS")
        val missingKey = run(production() - "OIDC_SIGNING_KEY")
        listOf("", " ", "\n", " \t\r\n").forEachIndexed { index, blank ->
            val both = run(production() + ("OIDC_SIGNING_KEY" to blank) + ("OIDC_CLIENTS" to blank))
            assertThat(both.said).`as`("both blank $index").isEqualTo(unset.said).contains("  OIDC_SIGNING_KEY: unset", "  OIDC_CLIENTS: unset")
            assertThat(both.code).isZero()
            val key = run(production() + ("OIDC_SIGNING_KEY" to blank))
            assertThat(key.said).`as`("key blank $index").isEqualTo(missingKey.said)
            assertThat(key.code).isEqualTo(1)
        }
    }

    @Test
    fun `counts values in the BETTER_AUTH_SECRETS form in each of the three places, and exits 1 on each`() {
        val envelope = SecretBox.ENVELOPE + "1$" + "ab".repeat(40)
        val box = SecretBox(site.secret)
        fun count(place: String) = run(production()).let { run ->
            assertThat(run.code).describedAs(place).isEqualTo(1)
            assertThat(run.said.last()).isEqualTo("\nNot ready: 1 stored value is in the BETTER_AUTH_SECRETS form.")
            run.said
        }
        val owner = site.fixtures.owner(now = site.clock.instant())
        site.database.jdbc.sql("""update "twoFactor" set "secret" = ? where "userId" = ?""").params(envelope, owner.id).update()
        assertThat(count("secret")).contains("    twoFactor secrets: 1", "    twoFactor backup codes: 0", "    open invite setups: 0")
        site.database.jdbc.sql("""update "twoFactor" set "secret" = ?, "backupCodes" = ? where "userId" = ?""").params(box.encrypt("s"), envelope, owner.id).update()
        assertThat(count("backup codes")).contains("    twoFactor secrets: 0", "    twoFactor backup codes: 1", "    open invite setups: 0")
        site.database.jdbc.sql("""update "twoFactor" set "backupCodes" = ? where "userId" = ?""").params(box.encrypt("[]"), owner.id).update()
        assertThat(run(production()).code).isZero()
        // Each open invite counts once, though both its values are in that form.
        val invite = """{"kind":"invite","email":"invitee@example.com","role":"member","createdAt":1,"wrongCodes":0,"setup":{"secret":"$envelope","backupCodes":"$envelope"}}"""
        val now = site.clock.instant()
        site.database.jdbc.sql("""insert into "verification" ("id", "identifier", "value", "expiresAt", "createdAt", "updatedAt") values ('i1', 'hashed', ?, ?, ?, ?)""")
            .params(invite, now.plus(Duration.ofDays(7)).toTimestamp(), now.toTimestamp(), now.toTimestamp()).update()
        assertThat(count("invite setup")).contains("    twoFactor secrets: 0", "    twoFactor backup codes: 0", "    open invite setups: 1")
        // An invite that has ended no longer counts.
        site.clock.advance(Duration.ofDays(8))
        assertThat(run(production()).code).isZero()
    }

    @Test
    fun `counts accounts and open invites whose email fails the account email rule, and only reports them`() {
        site.fixtures.person("a!b@example.com", now = site.clock.instant())
        site.fixtures.person("fine@example.com", now = site.clock.instant())
        val now = site.clock.instant()
        site.database.jdbc.sql("""insert into "verification" ("id", "identifier", "value", "expiresAt", "createdAt", "updatedAt") values ('i1', 'hashed', ?, ?, ?, ?)""")
            .params("""{"kind":"invite","email":"x@y","role":"member","createdAt":1,"wrongCodes":0}""", now.plus(Duration.ofDays(1)).toTimestamp(), now.toTimestamp(), now.toTimestamp())
            .update()
        val run = run(production())
        assertThat(run.code).isZero()
        assertThat(run.said).contains("    accounts: 1", "    open invites: 1")
        assertThat(run.said.joinToString("\n")).doesNotContain("a!b@example.com").doesNotContain("x@y")
    }

    @Test
    fun `on a terminal, the secret and database URL are typed hidden when the shell lacks them, and sign-in settings left unset skip the data`() {
        val env = production() - "BETTER_AUTH_SECRET" - "DATABASE_URL"
        val prompts = Typed(listOf(" ${site.secret} ", site.database.url))
        val run = run(env, prompts)
        assertThat(run.code).isZero()
        assertThat(run.said.take(2)).containsExactly("hidden: $PASTE_SECRET", "hidden: ${SettingsCheck.PASTE_DATABASE_URL}")
        assertThat(run.said).contains("\nStored data (read only):")
        shownNoValue(run, production())
        // With no sign-in setting at all, nothing is asked and the data isn't read.
        val off = production() - listOf("BETTER_AUTH_URL", "BETTER_AUTH_SECRET", "DATABASE_URL", "AUTH_OWNER_EMAIL")
        val quiet = run(off, Typed())
        assertThat(quiet.said).contains("  BETTER_AUTH_URL: unset", "\nStored data: not checked, since the sign-in settings aren't all set and ok.")
        assertThat(quiet.said).noneMatch { it.startsWith("hidden: ") }
        // Production always has sign-in on, so that isn't ready.
        assertThat(quiet.code).isEqualTo(1)
        assertThat(quiet.said.last()).isEqualTo("\nNot ready: the stored data wasn't checked.")
    }

    @Test
    fun `a database with no ledger, missing columns, or any migration unapplied, 0005 included, isn't ready`() {
        val empty = com.gahyki.theweb.support.TestDatabase.fresh(0)
        try {
            val run = runCli(null, listOf("settings:check"), production() + ("DATABASE_URL" to empty.url))
            assertThat(run.said).contains("  Migrations: no ledger yet; run npm run db:migrate.")
            assertThat(run.said).anyMatch { it.startsWith("  Columns missing: user.id, user.name,") }
            assertThat(run.code).isEqualTo(1)
            val columns = com.gahyki.theweb.db.MigrationCheck.EXPECTED_COLUMNS.values.sumOf { it.size }
            assertThat(run.said.last()).isEqualTo("\nNot ready: the database has no migration ledger; the database lacks $columns of Better Auth's columns.")
        } finally {
            empty.close()
        }
        // Kotlin reads and writes 0005's column, so it must be in too.
        site.database.jdbc.sql("""delete from "schemaMigration" where "name" = '0005_totp_last_step.sql'""").update()
        val before = run(production())
        assertThat(before.said).contains("  Migrations not applied yet: 0005_totp_last_step.sql.")
        assertThat(before.code).isEqualTo(1)
        assertThat(before.said.last()).isEqualTo("\nNot ready: migrations not applied: 0005_totp_last_step.sql.")
        site.database.jdbc.sql("""delete from "schemaMigration" where "name" = '0003_user_role.sql'""").update()
        val behind = run(production())
        assertThat(behind.said).contains("  Migrations not applied yet: 0003_user_role.sql, 0005_totp_last_step.sql.")
        assertThat(behind.code).isEqualTo(1)
        // Every migration in: ready.
        site.database.jdbc.sql("""insert into "schemaMigration" ("name") values ('0003_user_role.sql'), ('0005_totp_last_step.sql')""").update()
        val current = run(production())
        assertThat(current.said).contains("  Migrations: all applied.")
        assertThat(current.code).isZero()
    }

    @Test
    fun `a database it can't use gives a fixed reason and the SQLState, not the driver's words with the user, host or port`() {
        val parsed = java.net.URI(site.database.url)
        val closed = java.net.ServerSocket(0, 1, java.net.InetAddress.getByName("127.0.0.1")).use { it.localPort }
        val cases = listOf(
            "postgres://some_db_user:wrong-password-31@127.0.0.1:${parsed.port}/postgres" to
                "Error: The database check failed: the database refused the user or password (SQLState 28P01). Check DATABASE_URL.\n",
            "postgres://some_db_user:wrong-password-31@127.0.0.1:$closed/postgres" to
                "Error: The database check failed: it couldn't connect (SQLState 08001). Check DATABASE_URL.\n",
        )
        for ((url, expected) in cases) {
            val run = runCli(null, listOf("settings:check"), production() + ("DATABASE_URL" to url))
            assertThat(run.code).isEqualTo(1)
            assertThat(run.stderr).isEqualTo(expected)
            assertThat(run.said.joinToString("\n") + run.stderr).doesNotContain("some_db_user").doesNotContain(":$closed").doesNotContain(":${parsed.port}")
        }
    }

    @Test
    fun `the check only reads - a read-only transaction, selects only, then a rollback`() {
        val sql = ArrayList<String>()
        val calls = ArrayList<String>()
        com.gahyki.theweb.db.Pools.connect(site.database.parsed).use { real ->
            fun recorded(target: Any, type: Class<*>): Any = java.lang.reflect.Proxy.newProxyInstance(type.classLoader, arrayOf(type)) { _, method, args ->
                if (method.name in setOf("execute", "executeQuery") && args?.firstOrNull() is String) sql.add(args[0] as String)
                if (method.name in setOf("commit", "rollback")) calls.add(method.name)
                if (method.name == "prepareStatement") sql.add(args!![0] as String)
                val result = try {
                    method.invoke(target, *(args ?: emptyArray()))
                } catch (error: java.lang.reflect.InvocationTargetException) {
                    throw error.targetException
                }
                if (method.name == "createStatement") recorded(result, java.sql.Statement::class.java) else result
            }
            val connection = recorded(real, java.sql.Connection::class.java) as java.sql.Connection
            SettingsCheck(production(), Typed(interactive = false), { connection }, site.clock, com.gahyki.theweb.support.Repo.migrations).stored(connection)
        }
        assertThat(sql.first()).isEqualTo("set transaction read only")
        assertThat(sql.drop(1)).allMatch { it.trimStart().startsWith("select") }
        assertThat(calls).containsExactly("rollback")
    }
}
