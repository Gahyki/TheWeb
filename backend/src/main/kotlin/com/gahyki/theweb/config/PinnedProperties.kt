package com.gahyki.theweb.config

import org.springframework.boot.EnvironmentPostProcessor
import org.springframework.boot.SpringApplication
import org.springframework.core.Ordered
import org.springframework.core.env.ConfigurableEnvironment
import org.springframework.core.env.MapPropertySource
import org.springframework.core.env.StandardEnvironment

/**
 * Spring's properties are pinned, first in precedence, during AOT processing and at run time
 * alike, and the process environment is taken out of Spring's view: Settings reads it, so no
 * SERVER_* or SPRING_* variable can rebind the server or load a config file.
 */
class PinnedProperties : EnvironmentPostProcessor, Ordered {
    override fun postProcessEnvironment(environment: ConfigurableEnvironment, application: SpringApplication) {
        environment.propertySources.remove(StandardEnvironment.SYSTEM_ENVIRONMENT_PROPERTY_SOURCE_NAME)
        environment.propertySources.addFirst(MapPropertySource(NAME, PINNED))
    }

    override fun getOrder(): Int = Ordered.HIGHEST_PRECEDENCE

    companion object {
        const val NAME = "theweb-pinned"

        val PINNED: Map<String, Any> = mapOf(
            "spring.threads.virtual.enabled" to "true",
            "server.error.whitelabel.enabled" to "false",
            "server.error.include-stacktrace" to "never",
            "server.address" to "127.0.0.1",
            "server.max-http-request-header-size" to "${Settings.MAX_HEADER_BYTES}B",
            "server.servlet.context-path" to "",
            "server.shutdown" to "graceful",
            "spring.lifecycle.timeout-per-shutdown-phase" to "20s",
            "spring.main.banner-mode" to "off",
            "spring.main.log-startup-info" to "false",
            "spring.main.allow-bean-definition-overriding" to "false",
            "spring.main.lazy-initialization" to "false",
            "spring.jmx.enabled" to "false",
            "spring.config.location" to "optional:classpath:/theweb-no-config/",
            "spring.config.additional-location" to "",
            "spring.config.import" to "",
            "spring.profiles.active" to "",
            "logging.pattern.console" to "%-5level %msg%replace(%replace( %ex{short}){'[\\r\\n][\\s\\S]*', ''}){'^ \$', ''}%n%nopex",
            "logging.level.root" to "INFO",
        )
    }
}
