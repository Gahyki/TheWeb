package com.gahyki.theweb.support

import com.gahyki.theweb.TheWeb
import com.gahyki.theweb.config.Settings
import com.gahyki.theweb.db.ClosableDataSource
import org.springframework.boot.context.TypeExcludeFilter
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.boot.web.server.context.WebServerApplicationContext
import org.springframework.context.ConfigurableApplicationContext
import org.springframework.context.support.GenericApplicationContext
import org.springframework.core.env.StandardEnvironment
import org.springframework.core.type.classreading.MetadataReader
import org.springframework.core.type.classreading.MetadataReaderFactory
import java.time.Clock
import java.time.ZoneOffset

/** The settings a signed-in test app uses; BETTER_AUTH_SECRET is made up. */
object TestEnv {
    const val ORIGIN = "http://localhost:5173"
    const val SECRET = "fixture-secret-not-real-0123456789abcdefABCDEF"
    const val OWNER_EMAIL = "owner@example.com"

    fun signIn(database: TestDatabase, extra: Map<String, String> = emptyMap()): Map<String, String> = mapOf(
        "BETTER_AUTH_URL" to ORIGIN,
        "BETTER_AUTH_SECRET" to SECRET,
        "DATABASE_URL" to database.url,
        "AUTH_OWNER_EMAIL" to OWNER_EMAIL,
        "APP_ORIGIN" to ORIGIN,
        "ALLOWED_HOSTS" to "127.0.0.1,localhost",
    ) + extra
}

/**
 * The real app on a random 127.0.0.1 port. Test beans come in through `@TestConfiguration`
 * classes with `@Primary` beans; scanning skips every `@TestConfiguration`, so only the ones
 * passed here are used.
 */
class TestApp private constructor(val context: ConfigurableApplicationContext, val settings: Settings) : AutoCloseable {
    val port: Int get() = (context as WebServerApplicationContext).webServer!!.port
    val baseUrl: String get() = "http://127.0.0.1:$port"

    inline fun <reified T : Any> bean(): T = context.getBean(T::class.java)

    fun client(): TestClient = TestClient(baseUrl)

    fun raw(): RawHttp = RawHttp("127.0.0.1", port)

    /** Counts and fails the app's database connections. */
    val database: DataSourceSwitch by lazy { DataSourceSwitch(bean<ClosableDataSource>()) }

    override fun close() {
        context.close()
    }

    companion object {
        fun start(env: Map<String, String> = emptyMap(), vararg configs: Class<*>, environment: StandardEnvironment? = null): TestApp {
            val settings = Settings.load(mapOf("HOST" to "127.0.0.1") + env, TestClock.START_CLOCK).copy(port = 0)
            val application = TheWeb.application(settings, TestBeans::class.java, *configs)
            application.addInitializers({ context: ConfigurableApplicationContext ->
                (context as GenericApplicationContext).beanFactory.registerSingleton("testConfigurationExclusion", SkipTestConfigurations())
            })
            if (environment != null) application.setEnvironment(environment)
            return TestApp(application.run(), settings)
        }
    }
}

/** Scanning finds test classes too; this keeps `@TestConfiguration` out of it. */
class SkipTestConfigurations : TypeExcludeFilter() {
    override fun match(metadataReader: MetadataReader, metadataReaderFactory: MetadataReaderFactory): Boolean =
        metadataReader.annotationMetadata.hasAnnotation(TestConfiguration::class.java.name) ||
            metadataReader.annotationMetadata.hasMetaAnnotation(TestConfiguration::class.java.name)

    override fun equals(other: Any?): Boolean = other is SkipTestConfigurations

    override fun hashCode(): Int = javaClass.hashCode()
}

object TestClock {
    /** 2026-12-13T00:00:30.700Z, mid-minute, so windows are easy to reason about. */
    val START = java.time.Instant.parse("2026-12-13T00:00:30.700Z")
    val START_CLOCK: Clock = Clock.fixed(START, ZoneOffset.UTC)
}

