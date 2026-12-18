package com.gahyki.theweb

import com.gahyki.theweb.config.DotEnv
import com.gahyki.theweb.config.SettingError
import com.gahyki.theweb.config.Settings
import org.springframework.boot.SpringApplication
import org.springframework.context.ConfigurableApplicationContext
import org.springframework.context.support.GenericApplicationContext
import java.net.HttpURLConnection
import java.net.URI
import java.nio.file.Files
import java.nio.file.Path
import kotlin.system.exitProcess

fun main(args: Array<String>) {
    // At build time, AOT processing runs this too, with its own arguments; it fixes the bean set, which no setting changes.
    if (System.getProperty("spring.aot.processing") == "true") {
        TheWeb.application(Settings.load(emptyMap())).run()
        return
    }
    when (args.firstOrNull() ?: "serve") {
        "serve" -> serve()
        "health" -> exitProcess(health(System.getenv()))
        else -> {
            System.err.println("Usage: theweb [serve|health]")
            exitProcess(2)
        }
    }
}

private fun serve() {
    val settings = try {
        Settings.load(DotEnv.merge(System.getenv(), readDotEnv()))
    } catch (error: SettingError) {
        System.err.println("Error: ${error.message}")
        exitProcess(1)
    }
    TheWeb.application(settings).run()
}

private fun readDotEnv(): String? {
    val file = Path.of(".env")
    return if (Files.isRegularFile(file)) Files.readString(file) else null
}

/** GETs the local health route, for the image's health check. */
fun health(env: Map<String, String>): Int {
    val port = (env["PORT"] ?: env["API_PORT"] ?: "3001").toIntOrNull()?.takeIf { it in 1..65535 } ?: return 1
    return try {
        val connection = URI("http://127.0.0.1:$port/api/health").toURL().openConnection() as HttpURLConnection
        connection.connectTimeout = 2_000
        connection.readTimeout = 3_000
        connection.instanceFollowRedirects = false
        val status = connection.responseCode
        connection.disconnect()
        if (status == 200) 0 else 1
    } catch (_: Exception) {
        1
    }
}

object TheWeb {
    /** The app with `settings` registered before any bean is made; tests add their own sources. */
    fun application(settings: Settings, vararg sources: Class<*>): SpringApplication {
        val application = SpringApplication(TheWebApplication::class.java, *sources)
        application.addInitializers({ context: ConfigurableApplicationContext ->
            (context as GenericApplicationContext).beanFactory.registerSingleton("settings", settings)
        })
        return application
    }
}
