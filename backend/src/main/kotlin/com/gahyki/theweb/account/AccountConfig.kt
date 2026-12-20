package com.gahyki.theweb.account

import com.gahyki.theweb.config.Settings
import com.gahyki.theweb.contract.AppContract
import com.gahyki.theweb.contract.RegistrationContract
import com.gahyki.theweb.db.Db
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import java.time.Clock

@Configuration(proxyBeanMethods = false)
class AccountConfig {
    @Bean
    fun accountCheck(settings: Settings, db: Db, clock: Clock): AccountCheck = AccountCheck(settings, db, clock)

    @Bean
    fun ownAccountRows(db: Db): OwnAccountRows = OwnAccountRows(db)

    @Bean
    fun appContract(): AppContract = AppContract.current

    @Bean
    fun registrationContract(): RegistrationContract = RegistrationContract.current
}
