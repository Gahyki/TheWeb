package com.gahyki.theweb.gate

import com.gahyki.theweb.account.AccountCheck
import com.gahyki.theweb.account.AccountResult
import com.gahyki.theweb.contract.AppContract
import com.gahyki.theweb.http.BodyKind
import com.gahyki.theweb.http.ErrorFamily
import com.gahyki.theweb.http.GateRoute
import com.gahyki.theweb.http.Guard
import com.gahyki.theweb.http.Reply
import com.gahyki.theweb.http.RouteSpec
import com.gahyki.theweb.json.obj
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import java.nio.file.Path

@Configuration(proxyBeanMethods = false)
class GateConfig {
    /** The builds under the working directory, as `npm run build` writes them. */
    @Bean
    fun gateBuilds(contract: AppContract): GateBuilds = GateBuilds.under(Path.of("").toAbsolutePath(), contract)

    @Bean
    fun appGate(accounts: AccountCheck, contract: AppContract, builds: GateBuilds): GateRoute = AppGate(accounts, contract, builds)

    /** The account check as JSON, with the menu the account's role may open. No limiter and no cookies. */
    @Bean
    fun meRoute(accounts: AccountCheck, contract: AppContract): RouteSpec = RouteSpec(
        method = "GET",
        path = "/api/me",
        family = ErrorFamily.API,
        body = BodyKind.None,
        needsSignIn = false,
        guard = Guard.NONE,
    ) { call ->
        when (val checked = accounts.check(call)) {
            is AccountResult.Refused -> checked.reply()
            is AccountResult.Allowed -> {
                val account = checked.account
                val menu = contract.menuFor(account.role).map { obj("href" to it.href, "label" to it.label, "description" to it.description) }
                Reply.json(200, obj("email" to account.email, "role" to account.role.wire, "menu" to menu))
            }
        }
    }
}
