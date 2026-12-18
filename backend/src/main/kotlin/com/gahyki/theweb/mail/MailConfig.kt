package com.gahyki.theweb.mail

import com.gahyki.theweb.config.Settings
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration

@Configuration(proxyBeanMethods = false)
class MailConfig {
    @Bean
    fun alerts(mailer: Mailer, settings: Settings): Alerts = Alerts(mailer, settings)
}
