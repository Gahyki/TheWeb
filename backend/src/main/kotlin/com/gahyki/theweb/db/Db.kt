package com.gahyki.theweb.db

import com.gahyki.theweb.config.DatabaseUrl
import com.gahyki.theweb.config.Settings
import com.gahyki.theweb.crypto.RandomText
import com.zaxxer.hikari.HikariConfig
import com.zaxxer.hikari.HikariDataSource
import org.postgresql.ds.PGSimpleDataSource
import org.springframework.aot.hint.MemberCategory
import org.springframework.aot.hint.RuntimeHints
import org.springframework.aot.hint.RuntimeHintsRegistrar
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.ImportRuntimeHints
import org.springframework.context.annotation.Configuration
import org.springframework.jdbc.core.simple.JdbcClient
import org.springframework.jdbc.datasource.AbstractDataSource
import org.springframework.jdbc.datasource.DataSourceTransactionManager
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.TransactionDefinition
import org.springframework.transaction.support.TransactionTemplate
import java.sql.Connection
import java.sql.SQLException
import java.sql.Timestamp
import java.time.Instant
import java.time.temporal.ChronoUnit
import javax.sql.DataSource

/** Plain SQL and its transactions, READ COMMITTED. */
class Db(val jdbc: JdbcClient, val tx: TransactionTemplate) {
    fun <T> inTransaction(work: () -> T): T = tx.execute { work() }
}

/** Row ids the way Better Auth makes them: 32 characters from a-z, A-Z and 0-9. */
class Ids(private val random: RandomText) {
    fun next(): String = random.id()
}

/** A JavaScript Date's precision: milliseconds. */
fun Instant.toTimestamp(): Timestamp = Timestamp.from(truncatedTo(ChronoUnit.MILLIS))

@Configuration(proxyBeanMethods = false)
@ImportRuntimeHints(DbHints::class)
class DbConfig {
    /** Always defined: Hikari when sign-in is on, else a data source that refuses every connection. */
    @Bean(destroyMethod = "close")
    fun dataSource(settings: Settings): ClosableDataSource =
        settings.signIn?.let { ClosableDataSource(Pools.hikari(it.database)) } ?: ClosableDataSource(RefusingDataSource())

    @Bean
    fun transactionManager(dataSource: ClosableDataSource): PlatformTransactionManager = DataSourceTransactionManager(dataSource)

    @Bean
    fun transactionTemplate(manager: PlatformTransactionManager): TransactionTemplate = TransactionTemplate(manager).apply {
        isolationLevel = TransactionDefinition.ISOLATION_READ_COMMITTED
    }

    @Bean
    fun jdbcClient(dataSource: ClosableDataSource): JdbcClient = JdbcClient.create(dataSource)

    @Bean
    fun db(jdbc: JdbcClient, tx: TransactionTemplate): Db = Db(jdbc, tx)

    @Bean
    fun ids(random: RandomText): Ids = Ids(random)

    @Bean
    fun accountRows(db: Db, ids: Ids): AccountRows = AccountRows(db, ids)
}

/** A data source the context closes; it delegates, so a test can swap what it reaches. */
class ClosableDataSource(@Volatile var target: DataSource) : AbstractDataSource(), AutoCloseable {
    override fun getConnection(): Connection = target.connection

    override fun getConnection(username: String?, password: String?): Connection = target.getConnection(username, password)

    override fun close() {
        (target as? AutoCloseable)?.close()
    }
}

class RefusingDataSource : AbstractDataSource() {
    override fun getConnection(): Connection = throw SQLException("Sign-in is not configured.")

    override fun getConnection(username: String?, password: String?): Connection = connection
}

object Pools {
    /** At most 5 connections, 5 s to connect, idle ones closed after 10 s, none opened at start. */
    fun hikari(url: DatabaseUrl): HikariDataSource {
        val config = HikariConfig()
        config.dataSource = pgDataSource(url, simpleQueries = false)
        config.maximumPoolSize = 5
        config.minimumIdle = 0
        config.connectionTimeout = 5_000
        config.idleTimeout = 10_000
        config.initializationFailTimeout = -1
        config.poolName = "theweb"
        config.transactionIsolation = "TRANSACTION_READ_COMMITTED"
        return HikariDataSource(config)
    }

    /** One connection outside any pool, for db:migrate and the owner scripts. */
    fun connect(url: DatabaseUrl, simpleQueries: Boolean = false): Connection = pgDataSource(url, simpleQueries).connection

    /** pgjdbc's own data source, so no driver is looked up by name. */
    fun pgDataSource(url: DatabaseUrl, simpleQueries: Boolean): PGSimpleDataSource = PGSimpleDataSource().apply {
        setURL(url.jdbcUrl)
        url.user?.let { user = it }
        url.password?.let { password = it }
        for ((name, value) in url.properties) setProperty(name, value)
        if (simpleQueries) setProperty("preferQueryMode", "simple")
    }
}

/** pgjdbc makes its TLS socket factory from the class name in `sslfactory`. */
class DbHints : RuntimeHintsRegistrar {
    override fun registerHints(hints: RuntimeHints, classLoader: ClassLoader?) {
        hints.reflection().registerTypeIfPresent(classLoader, "org.postgresql.ssl.DefaultJavaSSLFactory", MemberCategory.INVOKE_PUBLIC_CONSTRUCTORS)
    }
}
