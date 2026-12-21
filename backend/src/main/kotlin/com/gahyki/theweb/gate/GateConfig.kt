package com.gahyki.theweb.gate

import com.gahyki.theweb.account.AccountCheck
import com.gahyki.theweb.account.AccountResult
import com.gahyki.theweb.account.OwnAccountRows
import com.gahyki.theweb.config.Logs
import com.gahyki.theweb.contract.AppContract
import com.gahyki.theweb.http.BodyKind
import com.gahyki.theweb.http.Call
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
    /** The site's build under the working directory, as `npm run build` writes it. */
    @Bean
    fun gateBuild(contract: AppContract): GateBuild = GateBuild.under(Path.of("").toAbsolutePath(), contract)

    @Bean
    fun appGate(accounts: AccountCheck, contract: AppContract, landing: GateBuild): GateRoute = AppGate(accounts, contract, landing)

    /**
     * The account check as JSON, with the account's names and the menu its role may open. The names
     * are a read of their own, so the gate's check never needs their columns. No limiter and no cookies.
     */
    @Bean
    fun meRoute(accounts: AccountCheck, own: OwnAccountRows, contract: AppContract): RouteSpec = RouteSpec(
        method = "GET",
        path = "/api/me",
        family = ErrorFamily.API,
        body = BodyKind.None,
        needsSignIn = false,
        guard = Guard.NONE,
    ) { call -> me(call, accounts, own, contract) }

    private fun me(call: Call, accounts: AccountCheck, own: OwnAccountRows, contract: AppContract): Reply {
        val account = when (val checked = accounts.check(call)) {
            is AccountResult.Refused -> return checked.reply()
            is AccountResult.Allowed -> checked.account
        }
        val names = try {
            own.names(account.id)
        } catch (error: Exception) {
            Logs.failure("Name read failed. ${account.id}", error)
            return AccountResult.Refused.UNAVAILABLE.reply()
        } ?: return AccountResult.Refused.SIGNED_OUT.reply()
        val menu = contract.menuFor(account.role).map { obj("href" to it.href, "label" to it.label, "description" to it.description) }
        return Reply.json(
            200,
            obj("email" to account.email, "role" to account.role.wire, "firstName" to names.firstName, "lastName" to names.lastName, "menu" to menu),
        )
    }
}
