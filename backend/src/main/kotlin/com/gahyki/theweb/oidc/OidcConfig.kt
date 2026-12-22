package com.gahyki.theweb.oidc

import com.gahyki.theweb.account.AccountCheck
import com.gahyki.theweb.account.OwnAccountRows
import com.gahyki.theweb.config.Settings
import com.gahyki.theweb.db.Db
import com.gahyki.theweb.db.Ids
import com.gahyki.theweb.events.AuthEventSink
import com.gahyki.theweb.limits.PerIpLimiter
import com.gahyki.theweb.limits.SlotTable
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import java.security.SecureRandom
import java.time.Clock

/** The OpenID Connect provider. Every route is always defined; while OIDC is off each answers as if absent. */
@Configuration(proxyBeanMethods = false)
class OidcConfig {
    @Bean
    fun oidcRows(db: Db, ids: Ids, random: SecureRandom, clock: Clock): OidcRows = OidcRows(db, ids, random, clock)

    @Bean
    fun oidcKit(
        settings: Settings,
        accounts: AccountCheck,
        own: OwnAccountRows,
        rows: OidcRows,
        sink: AuthEventSink,
        limiter: PerIpLimiter,
        slots: SlotTable,
        clock: Clock,
    ): OidcKit = OidcKit(settings, accounts, own, rows, sink, limiter, slots, clock)

    @Bean
    fun authorizeRoute(kit: OidcKit) = AuthorizeRoute(kit)

    @Bean
    fun tokenRoutes(kit: OidcKit) = TokenRoutes(kit)

    @Bean
    fun providerRoutes(kit: OidcKit) = ProviderRoutes(kit)

    @Bean
    fun oidcDiscoveryRoute(routes: ProviderRoutes) = routes.discovery()

    @Bean
    fun oidcJwksRoute(routes: ProviderRoutes) = routes.jwks()

    @Bean
    fun oidcAuthorizeRoute(route: AuthorizeRoute) = route.route()

    @Bean
    fun oidcTokenRoute(routes: TokenRoutes) = routes.token()

    @Bean
    fun oidcUserinfoRoute(routes: ProviderRoutes) = routes.userinfo()

    @Bean
    fun oidcRevokeRoute(routes: TokenRoutes) = routes.revoke()
}
