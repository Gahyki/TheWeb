package com.gahyki.theweb.config

import com.gahyki.theweb.crypto.CookieSigner
import com.gahyki.theweb.crypto.Hex
import com.gahyki.theweb.crypto.PasswordHash
import com.gahyki.theweb.crypto.RandomText
import com.gahyki.theweb.crypto.SecretBox
import org.springframework.boot.context.event.ApplicationReadyEvent
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import org.springframework.context.annotation.ImportRuntimeHints
import org.springframework.context.event.EventListener
import java.security.SecureRandom
import java.time.Clock

@Configuration(proxyBeanMethods = false)
@ImportRuntimeHints(ResourceHints::class)
class CoreBeans {
    @Bean
    fun clock(): Clock = Clock.systemUTC()

    @Bean
    fun secureRandom(): SecureRandom = SecureRandom()

    @Bean
    fun randomText(random: SecureRandom): RandomText = RandomText(random)

    @Bean
    fun passwordHash(random: SecureRandom): PasswordHash = PasswordHash(random)

    /** With sign-in off, a box under a throwaway key, which opens nothing stored. */
    @Bean
    fun secretBox(settings: Settings, random: SecureRandom): SecretBox = SecretBox(settings.signIn?.secret ?: throwaway(random), random)

    /** With sign-in off, a signer under a throwaway key; the pipeline doesn't use it then. */
    @Bean
    fun cookieSigner(settings: Settings, random: SecureRandom): CookieSigner = CookieSigner(settings.signIn?.secret ?: throwaway(random))

    @Bean
    fun startupLog(settings: Settings): StartupLog = StartupLog(settings)

    private fun throwaway(random: SecureRandom) = Hex.encode(ByteArray(32).also(random::nextBytes))
}

/** One line once the server is up, plus why sign-in or OpenID Connect is off when it was set up wrong. */
class StartupLog(private val settings: Settings) {
    @EventListener(ApplicationReadyEvent::class)
    fun started() {
        settings.signInRefusal?.let { Logs.error("Sign-in is not configured. $it") }
        settings.oidcRefusal?.let { Logs.error("OpenID Connect is not configured. $it") }
        Logs.info(settings.summary())
    }
}
