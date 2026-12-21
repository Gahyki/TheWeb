package com.gahyki.theweb.gate

import com.gahyki.theweb.account.AccountCheck
import com.gahyki.theweb.account.AccountResult
import com.gahyki.theweb.contract.AppContract
import com.gahyki.theweb.http.Call
import com.gahyki.theweb.http.GateRoute
import com.gahyki.theweb.http.Reply

/**
 * The app host's paths outside /api. The pipeline has already refused other methods and any body, and
 * set the gate's headers. Signed out, every path gets the same 302; signed in, only the landing opens,
 * for every account, read from the path as sent, before any decoding.
 */
class AppGate(private val accounts: AccountCheck, private val contract: AppContract, private val landing: GateBuild) : GateRoute {
    override fun handle(call: Call): Reply {
        // /sign-in is the site's page; one that reaches the gate is misrouted, and must not redirect to itself.
        if (call.path == SIGN_IN) return NOT_FOUND
        val checked = accounts.check(call)
        if (checked == AccountResult.Refused.NOT_CONFIGURED || checked == AccountResult.Refused.UNAVAILABLE) return Reply.text(503, "Sign-in is unavailable.")
        if (checked !is AccountResult.Allowed) return TO_SIGN_IN
        if (call.path != contract.landingPath) return NOT_FOUND
        val build = landing.current() ?: return Reply.text(503, "The app isn't built.")
        return build.index.reply(call, listOf("Content-Security-Policy" to contract.siteCsp))
    }

    companion object {
        const val SIGN_IN = "/sign-in"
        val NOT_FOUND: Reply get() = Reply.text(404, "Not found.")

        /** Empty, with no Content-Type. */
        val TO_SIGN_IN: Reply get() = Reply.empty(302).withHeader("Location", SIGN_IN)
    }
}
