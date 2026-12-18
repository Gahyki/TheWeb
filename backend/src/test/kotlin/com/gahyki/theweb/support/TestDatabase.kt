package com.gahyki.theweb.support

import com.gahyki.theweb.config.AuthSettings
import com.gahyki.theweb.config.DatabaseUrl
import com.gahyki.theweb.db.ClosableDataSource
import com.gahyki.theweb.db.Migration
import com.gahyki.theweb.db.Migrations
import com.gahyki.theweb.db.Pools
import com.zaxxer.hikari.HikariDataSource
import org.junit.jupiter.api.Assumptions
import org.springframework.jdbc.core.simple.JdbcClient
import java.net.URI
import java.nio.file.Path
import java.security.SecureRandom
import javax.sql.DataSource

/** Every "rateLimit" key, in order. */
fun JdbcClient.rateLimitKeys(): List<String> = sql("""select "key" from "rateLimit" order by "key"""").query(String::class.java).list().filterNotNull()

/** Paths in the repository, from the test task's working directory. */
object Repo {
    val root: Path = Path.of(System.getProperty("theweb.repoRoot") ?: "..").toAbsolutePath().normalize()

    val migrations: List<Migration> get() = Migrations.fromDirectory(root.resolve("db/migrations"))
}

/**
 * A fresh `test_<12 hex>` database on TEST_DATABASE_URL's local server, with all migrations or the
 * first `applied`. Without TEST_DATABASE_URL the test is skipped, unless CI or GITHUB_ACTIONS is
 * set, when it fails.
 */
class TestDatabase private constructor(val name: String, private val server: String) : AutoCloseable {
    /** The database's postgres:// URL, as DATABASE_URL takes it. */
    val url: String = server.substringBeforeLast("/") + "/" + name
    val parsed: DatabaseUrl = AuthSettings.parseDatabaseUrl(url)
    val dataSource: HikariDataSource = Pools.hikari(parsed)
    val jdbc: JdbcClient = JdbcClient.create(dataSource)

    fun migrate(migrations: List<Migration>) {
        Pools.connect(parsed, simpleQueries = true).use { connection ->
            connection.createStatement().use { statement -> for (migration in migrations) statement.execute(migration.sql) }
        }
    }

    override fun close() {
        dataSource.close()
        admin(server) { it.execute("drop database if exists \"$name\" with (force)") }
    }

    companion object {
        private val random = SecureRandom()

        /** The server URL, or a skip (a failure in CI). */
        fun serverUrl(): String {
            val url = System.getenv("TEST_DATABASE_URL")
            if (url.isNullOrEmpty()) {
                val ci = !System.getenv("CI").isNullOrEmpty() || !System.getenv("GITHUB_ACTIONS").isNullOrEmpty()
                if (ci) throw IllegalStateException("TEST_DATABASE_URL must be set in CI.")
                Assumptions.abort<Unit>("TEST_DATABASE_URL is not set")
            }
            val host = URI(url!!).host
            check(host == "127.0.0.1" || host == "localhost") { "TEST_DATABASE_URL must be a local database." }
            return url
        }

        fun fresh(applied: Int? = null): TestDatabase {
            val server = serverUrl()
            val name = "test_" + ByteArray(6).also(random::nextBytes).joinToString("") { "%02x".format(it) }
            admin(server) { it.execute("create database \"$name\"") }
            val database = TestDatabase(name, server)
            try {
                val all = Repo.migrations
                database.migrate(if (applied == null) all else all.take(applied))
            } catch (error: Exception) {
                database.close()
                throw error
            }
            return database
        }

        private fun admin(server: String, work: (java.sql.Statement) -> Unit) {
            Pools.connect(AuthSettings.parseDatabaseUrl(server)).use { connection ->
                connection.autoCommit = true
                connection.createStatement().use(work)
            }
        }
    }
}

/**
 * Wraps the app's data source: counts connections and can fail them, so a test can show a
 * request never reached the database or that a failure is handled.
 */
class DataSourceSwitch(private val holder: ClosableDataSource) {
    private val original: DataSource = holder.target
    private val counter = java.util.concurrent.atomic.AtomicInteger()

    @Volatile
    var failing: Boolean = false

    val connections: Int get() = counter.get()

    init {
        holder.target = object : org.springframework.jdbc.datasource.AbstractDataSource() {
            override fun getConnection(): java.sql.Connection {
                counter.incrementAndGet()
                if (failing) throw java.sql.SQLException("Connection terminated unexpectedly")
                return original.connection
            }

            override fun getConnection(username: String?, password: String?): java.sql.Connection = connection
        }
    }

    fun reset() {
        counter.set(0)
        failing = false
    }

    fun restore() {
        holder.target = original
    }
}
