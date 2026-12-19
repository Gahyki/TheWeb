package com.gahyki.theweb.auth

import com.gahyki.theweb.account.AccountCheck
import com.gahyki.theweb.account.OwnAccountRows
import com.gahyki.theweb.config.Settings
import com.gahyki.theweb.contract.RegistrationContract
import com.gahyki.theweb.crypto.CookieSigner
import com.gahyki.theweb.crypto.PasswordHash
import com.gahyki.theweb.crypto.RandomText
import com.gahyki.theweb.crypto.SecretBox
import com.gahyki.theweb.db.Db
import com.gahyki.theweb.db.Ids
import com.gahyki.theweb.events.AuthEventSink
import com.gahyki.theweb.limits.Budgets
import com.gahyki.theweb.limits.HourlySlots
import com.gahyki.theweb.limits.PerIpLimiter
import com.gahyki.theweb.limits.WindowBudget
import com.gahyki.theweb.mail.Alerts
import com.gahyki.theweb.validation.ConstantTime
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import java.time.Clock

/** The sign-in routes, the account's own routes and the sign-in log. Every bean is always defined; with sign-in off the routes answer 503 before they run. */
@Configuration(proxyBeanMethods = false)
class SignInConfig {
    @Bean
    fun signInLog(db: Db, ids: Ids, slots: HourlySlots, alerts: Alerts): SignInLog = SignInLog(db, ids, slots, alerts)

    @Bean
    fun authRows(db: Db, ids: Ids): AuthRows = AuthRows(db, ids)

    @Bean
    fun pendingSignIns(db: Db, ids: Ids, random: RandomText, clock: Clock): PendingSignIns = PendingSignIns(db, ids, random, clock)

    @Bean
    fun signInKit(
        settings: Settings,
        signer: CookieSigner,
        sink: AuthEventSink,
        limiter: PerIpLimiter,
        windowBudget: WindowBudget,
        budgets: Budgets,
    ): SignInKit = SignInKit(settings, signer, sink, limiter, windowBudget, budgets)

    @Bean
    fun signInRoutes(kit: SignInKit, rows: AuthRows, pending: PendingSignIns, hasher: PasswordHash): SignInRoutes =
        SignInRoutes(kit, rows, pending, hasher)

    @Bean
    fun codeCompare(): CodeCompare = CodeCompare { stored, sent -> ConstantTime.equals(stored, sent) }

    @Bean
    fun codeCheckRoutes(kit: SignInKit, rows: AuthRows, pending: PendingSignIns, box: SecretBox, compare: CodeCompare): CodeCheckRoutes =
        CodeCheckRoutes(kit, rows, pending, box, compare)

    @Bean
    fun signInEmailRoute(routes: SignInRoutes) = routes.signIn()

    @Bean
    fun signOutRoute(routes: SignInRoutes) = routes.signOut()

    @Bean
    fun getSessionRoute(routes: SignInRoutes) = routes.getSession()

    @Bean
    fun verifyTotpRoute(routes: CodeCheckRoutes) = routes.verifyTotp()

    @Bean
    fun verifyBackupCodeRoute(routes: CodeCheckRoutes) = routes.verifyBackupCode()

    @Bean
    fun accountRoutes(kit: SignInKit, accounts: AccountCheck, own: OwnAccountRows, contract: RegistrationContract): AccountRoutes =
        AccountRoutes(kit, accounts, own, contract)

    @Bean
    fun accountNameRoute(routes: AccountRoutes) = routes.name()

    @Bean
    fun accountDeleteRoute(routes: AccountRoutes) = routes.delete()
}
