package com.gahyki.theweb.db

import java.nio.file.Files
import java.nio.file.Path
import java.sql.Connection
import java.sql.SQLException

data class Migration(val name: String, val sql: String)

object Migrations {
    /** The `.sql` files in a directory, in code-unit name order, as the TypeScript db:migrate sorted them. */
    fun fromDirectory(directory: Path): List<Migration> =
        Files.list(directory).use { stream ->
            stream.filter { it.fileName.toString().endsWith(".sql") }
                .map { Migration(it.fileName.toString(), Files.readString(it)) }
                .toList()
        }.sortedWith(compareBy(CODE_UNITS) { it.name })

    /** The same files as copied into the build. */
    fun bundled(): List<Migration> {
        val loader = Migrations::class.java.classLoader
        val index = loader.getResourceAsStream("db/migrations/index")?.use { it.readBytes().toString(Charsets.UTF_8) }
            ?: error("db/migrations/index is missing from the build.")
        return index.lines().filter { it.isNotBlank() }.map { name ->
            val sql = loader.getResourceAsStream("db/migrations/$name")!!.use { it.readBytes().toString(Charsets.UTF_8) }
            Migration(name, sql)
        }.sortedWith(compareBy(CODE_UNITS) { it.name })
    }

    /** JavaScript's default sort: UTF-16 code units, which String.compareTo already is. */
    private val CODE_UNITS: Comparator<String> = Comparator { a, b -> a.compareTo(b) }
}

/**
 * The TypeScript db:migrate in Kotlin: the ledger table, then each file not in it, in order, each in its own
 * transaction with `lock_timeout = '5s'`, the whole file as one query, then its ledger row.
 */
class Migrator(private val connection: Connection) {
    /** Applies what is missing and returns the names applied; `applied` hears each one as it commits. */
    fun migrate(migrations: List<Migration>, applied: (String) -> Unit = {}): List<String> {
        val names = ArrayList<String>()
        connection.autoCommit = true
        connection.createStatement().use { it.execute(LEDGER) }
        val done = HashSet<String>()
        connection.createStatement().use { statement ->
            statement.executeQuery("select \"name\" from \"schemaMigration\"").use { rows -> while (rows.next()) done.add(rows.getString(1)) }
        }
        for (migration in migrations) {
            if (migration.name in done) continue
            connection.autoCommit = false
            try {
                connection.createStatement().use { statement ->
                    statement.execute("set local lock_timeout = '5s'")
                    statement.execute(migration.sql)
                }
                connection.prepareStatement("insert into \"schemaMigration\" (\"name\") values (?)").use {
                    it.setString(1, migration.name)
                    it.executeUpdate()
                }
                connection.commit()
            } catch (error: SQLException) {
                connection.rollback()
                throw error
            } finally {
                connection.autoCommit = true
            }
            names.add(migration.name)
            applied(migration.name)
        }
        return names
    }

    companion object {
        const val LEDGER =
            "create table if not exists \"schemaMigration\" (\"name\" text primary key, \"appliedAt\" timestamptz not null default now())"
    }
}

/** The owner scripts' check before they ask or write anything. */
object MigrationCheck {
    const val TO_MIGRATE = "The database is missing a migration; run npm run db:migrate."

    /** Better Auth 1.7.30's columns, which its own check required; the ledger covers later migrations such as 0005. */
    val EXPECTED_COLUMNS: Map<String, List<String>> = mapOf(
        "user" to listOf("id", "name", "email", "emailVerified", "image", "createdAt", "updatedAt", "twoFactorEnabled", "role"),
        "session" to listOf("id", "expiresAt", "token", "createdAt", "updatedAt", "ipAddress", "userAgent", "userId", "twoFactorVerified"),
        "account" to listOf(
            "id", "accountId", "providerId", "userId", "accessToken", "refreshToken", "idToken",
            "accessTokenExpiresAt", "refreshTokenExpiresAt", "scope", "password", "createdAt", "updatedAt",
        ),
        "verification" to listOf("id", "identifier", "value", "expiresAt", "createdAt", "updatedAt"),
        "twoFactor" to listOf("id", "secret", "backupCodes", "userId", "verified", "failedVerificationCount", "lockedUntil"),
        "rateLimit" to listOf("id", "key", "count", "lastRequest"),
        "authEvent" to listOf("id", "createdAt", "ipAddress", "userAgent", "path", "status", "code", "bucket", "count", "account"),
    )

    /** Expected `table.column`s the database lacks. */
    fun missingColumns(connection: Connection): List<String> {
        val present = HashSet<String>()
        connection.prepareStatement(
            "select \"table_name\", \"column_name\" from information_schema.columns where \"table_schema\" = current_schema()",
        ).use { statement ->
            statement.executeQuery().use { rows -> while (rows.next()) present.add("${rows.getString(1)}.${rows.getString(2)}") }
        }
        return EXPECTED_COLUMNS.flatMap { (table, columns) -> columns.map { "$table.$it" } }.filter { it !in present }
    }

    /** Files the ledger doesn't list; none when there is no ledger yet. */
    fun unapplied(connection: Connection, migrations: List<Migration>): List<String> {
        val applied = HashSet<String>()
        try {
            connection.createStatement().use { statement ->
                statement.executeQuery("select \"name\" from \"schemaMigration\"").use { rows -> while (rows.next()) applied.add(rows.getString(1)) }
            }
        } catch (error: SQLException) {
            if (error.sqlState == "42P01") return emptyList()
            throw error
        }
        return migrations.map { it.name }.filter { it !in applied }
    }

    /** Null when the database is current, else the text the scripts stop with. */
    fun problem(connection: Connection, migrations: List<Migration>): String? {
        val wasAuto = connection.autoCommit
        connection.autoCommit = true
        try {
            val columns = missingColumns(connection)
            if (columns.isNotEmpty()) {
                return "$TO_MIGRATE\n\nDatabase schema mismatch: missing ${columns.joinToString(", ")}."
            }
            val missing = unapplied(connection, migrations)
            if (missing.isNotEmpty()) return "$TO_MIGRATE\n\nNot applied yet: ${missing.joinToString(", ")}."
            return null
        } finally {
            connection.autoCommit = wasAuto
        }
    }
}
