package com.gahyki.theweb.oidc

import com.gahyki.theweb.db.Db
import com.gahyki.theweb.db.Ids
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import java.security.SecureRandom
import java.time.Clock

@Configuration(proxyBeanMethods = false)
class OidcConfig {
    @Bean
    fun oidcRows(db: Db, ids: Ids, random: SecureRandom, clock: Clock): OidcRows = OidcRows(db, ids, random, clock)
}
