package com.gahyki.theweb.registration

import com.gahyki.theweb.config.Settings
import com.gahyki.theweb.crypto.PasswordHash
import com.gahyki.theweb.crypto.RandomText
import com.gahyki.theweb.crypto.SecretBox
import com.gahyki.theweb.db.AccountRows
import com.gahyki.theweb.db.Db
import com.gahyki.theweb.db.Ids
import com.gahyki.theweb.events.AuthEventSink
import com.gahyki.theweb.http.BodyKind
import com.gahyki.theweb.http.ErrorFamily
import com.gahyki.theweb.http.Guard
import com.gahyki.theweb.http.RouteSpec
import com.gahyki.theweb.limits.Budgets
import com.gahyki.theweb.limits.PerIpLimiter
import com.gahyki.theweb.limits.WindowBudget
import com.gahyki.theweb.mail.Alerts
import com.gahyki.theweb.validation.ObjectSchema
import com.gahyki.theweb.validation.Passwords
import com.gahyki.theweb.validation.Patterns
import com.gahyki.theweb.validation.personName
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import java.time.Clock

@Configuration(proxyBeanMethods = false)
class RegistrationConfig {
    @Bean
    fun inviteRows(db: Db, ids: Ids, clock: Clock): InviteRows = InviteRows(db, ids, clock)

    @Bean
    fun accountLookup(db: Db): AccountLookup = AccountLookup(db)

    @Bean
    fun inviteStore(rows: InviteRows, accounts: AccountLookup, random: RandomText): InviteStore = InviteStore(rows, accounts, random)

    @Bean
    fun registration(
        invites: InviteStore,
        rows: InviteRows,
        accounts: AccountLookup,
        accountRows: AccountRows,
        db: Db,
        box: SecretBox,
        random: RandomText,
        hasher: PasswordHash,
        windowBudget: WindowBudget,
        budgets: Budgets,
        limiter: PerIpLimiter,
        sink: AuthEventSink,
        alerts: Alerts,
        settings: Settings,
        clock: Clock,
    ): Registration = Registration(invites, rows, accounts, accountRows, db, box, random, hasher, windowBudget, budgets, limiter, sink, alerts, settings, clock)

    @Bean
    fun registerCheckRoute(registration: Registration): RouteSpec = route(registration, RegisterStep.CHECK, TOKEN_ONLY)

    @Bean
    fun registerStartRoute(registration: Registration): RouteSpec = route(registration, RegisterStep.START, START_BODY)

    @Bean
    fun registerFinishRoute(registration: Registration): RouteSpec = route(registration, RegisterStep.FINISH, FINISH_BODY)

    private fun route(registration: Registration, step: RegisterStep, schema: ObjectSchema) = RouteSpec(
        method = "POST",
        path = "/api/auth${step.path}",
        family = ErrorFamily.AUTH,
        body = BodyKind.Schema(schema),
        needsSignIn = true,
        guard = Guard.SIGN_IN,
        onRefused = { registration.refusedEarly(step, it) },
    ) { registration.handle(step, it) }

    companion object {
        val TOKEN_ONLY: ObjectSchema = ObjectSchema.of { string("token", pattern = Patterns.INVITE_TOKEN) }

        /** The names are checked here as well as at finish, so a bad one is refused before any setup. */
        val START_BODY: ObjectSchema = ObjectSchema.of {
            string("token", pattern = Patterns.INVITE_TOKEN)
            personName("firstName")
            personName("lastName")
        }

        /** The 12-128 check stays the step's, after the invite's, as today; the cap only bounds what reaches it. */
        val FINISH_BODY: ObjectSchema = ObjectSchema.of {
            string("token", pattern = Patterns.INVITE_TOKEN)
            string("password", maxLength = PASSWORD_CAP) { if (Passwords.isAcceptableNew(it)) null else NEW_PASSWORD_REASON }
            string("code", pattern = Patterns.TOTP_CODE)
            personName("firstName")
            personName("lastName")
        }

        const val PASSWORD_CAP = 1024

        const val NEW_PASSWORD_REASON = "Invalid string: must not hold control characters, unpaired surrogates or U+FFFD"
    }
}
