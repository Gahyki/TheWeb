package com.gahyki.theweb.site

import com.gahyki.theweb.config.Settings
import com.gahyki.theweb.http.RouteSpec
import com.gahyki.theweb.mail.Mailer
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import java.time.Clock

/** Every bean is always defined; whether SMTP or a GitHub token is set is decided inside them. */
@Configuration(proxyBeanMethods = false)
class SiteConfig {
    @Bean
    fun siteMailer(settings: Settings): Mailer = SiteMailer(settings)

    @Bean
    fun githubUpstream(): GithubUpstream = JdkGithubUpstream()

    @Bean
    fun githubSnapshots(settings: Settings, upstream: GithubUpstream, clock: Clock): GithubSnapshots =
        GithubSnapshots(settings.githubUsername, settings.githubToken, upstream, clock)

    @Bean
    fun contactLimiter(settings: Settings, clock: Clock): ContactLimiter =
        ContactLimiter(settings.contactRateLimit, settings.contactRateLimitWindowMs, clock)

    @Bean
    fun ageRoute(settings: Settings): RouteSpec = ProfileAge.route(settings)

    @Bean
    fun githubRoute(snapshots: GithubSnapshots): RouteSpec = GithubSnapshots.route(snapshots)

    @Bean
    fun contactRoute(settings: Settings, limiter: ContactLimiter, mailer: Mailer): RouteSpec = ContactForm.route(settings, limiter, mailer)
}
