package com.gahyki.theweb.config

import com.gahyki.theweb.support.TestApp
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.boot.tomcat.TomcatWebServer
import org.springframework.boot.web.server.context.WebServerApplicationContext
import org.springframework.core.env.StandardEnvironment
import org.springframework.core.env.SystemEnvironmentPropertySource
import java.net.InetAddress

class PinnedPropertiesTest {
    @Test
    fun `H21 SERVER and SPRING variables can't rebind the server or change its limits`() {
        val environment = StandardEnvironment()
        environment.propertySources.replace(
            StandardEnvironment.SYSTEM_ENVIRONMENT_PROPERTY_SOURCE_NAME,
            SystemEnvironmentPropertySource(
                StandardEnvironment.SYSTEM_ENVIRONMENT_PROPERTY_SOURCE_NAME,
                mapOf(
                    "SERVER_ADDRESS" to "0.0.0.0",
                    "SERVER_SERVLET_CONTEXT_PATH" to "/moved",
                    "SERVER_MAX_HTTP_REQUEST_HEADER_SIZE" to "1KB",
                    "SPRING_THREADS_VIRTUAL_ENABLED" to "false",
                    "SPRING_CONFIG_IMPORT" to "file:/nonexistent/theweb.properties",
                ),
            ),
        )
        TestApp.start(environment = environment).use { app ->
            val tomcat = (app.context as WebServerApplicationContext).webServer as TomcatWebServer
            assertThat(tomcat.tomcat.connector.getProperty("address")).isEqualTo(InetAddress.getByName("127.0.0.1"))
            assertThat(app.client().get("/api/health").status).isEqualTo(200)
            assertThat(app.client().get("/api/health", mapOf("X-Pad" to "p".repeat(4000))).status).isEqualTo(200)
            assertThat(app.context.environment.getProperty("spring.threads.virtual.enabled")).isEqualTo("true")
            assertThat(app.context.environment.propertySources.contains(StandardEnvironment.SYSTEM_ENVIRONMENT_PROPERTY_SOURCE_NAME)).isFalse()
        }
    }
}
