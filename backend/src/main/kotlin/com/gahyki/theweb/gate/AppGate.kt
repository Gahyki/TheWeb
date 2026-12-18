package com.gahyki.theweb.gate

import com.gahyki.theweb.account.AccountCheck
import com.gahyki.theweb.account.AccountResult
import com.gahyki.theweb.contract.AppContract
import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.http.Call
import com.gahyki.theweb.http.GateRoute
import com.gahyki.theweb.http.Reply

/** What a signed-in path names, read from the path as sent, before any decoding. */
sealed interface GateTarget {
    data object Landing : GateTarget

    data class Page(val path: String) : GateTarget

    data class Asset(val name: String) : GateTarget

    companion object {
        /** Null for anything but `/`, an exact page path or `/sandbox-assets/<name>`. */
        fun of(path: String, contract: AppContract): GateTarget? {
            if (path == contract.landingPath) return Landing
            if (contract.pageAt(path) != null) return Page(path)
            val prefix = contract.sandboxAssets + "/"
            if (path.startsWith(prefix)) {
                val name = path.substring(prefix.length)
                if (GateBuild.ASSET_NAME.matches(name)) return Asset(name)
            }
            return null
        }
    }
}

/**
 * The app host's private pages: every path outside /api. The pipeline has already refused other
 * methods and any body, and set the gate's headers. Signed out, every path gets the same 302, so no
 * page's existence shows; signed in, a path opens only for a role at or above its page's.
 */
class AppGate(private val accounts: AccountCheck, private val contract: AppContract, private val builds: GateBuilds) : GateRoute {
    override fun handle(call: Call): Reply {
        // /sign-in is the site's page; one that reaches the gate is misrouted, and must not redirect to itself.
        if (call.path == SIGN_IN) return NOT_FOUND
        val account = when (val checked = accounts.check(call)) {
            is AccountResult.Allowed -> checked.account
            AccountResult.Refused.NOT_CONFIGURED, AccountResult.Refused.UNAVAILABLE -> return Reply.text(503, "Sign-in is unavailable.")
            else -> return TO_SIGN_IN
        }
        val target = GateTarget.of(call.path, contract) ?: return NOT_FOUND
        val minimum = minimumRole(target) ?: return NOT_FOUND
        if (!account.role.rankAtLeast(minimum)) return NOT_FOUND
        val landing = target == GateTarget.Landing
        val build = (if (landing) builds.app else builds.sandbox).current()
            ?: return Reply.text(503, if (landing) "The app isn't built." else "The sandbox isn't built.")
        return when (target) {
            GateTarget.Landing -> build.index.reply(call, listOf("Content-Security-Policy" to contract.siteCsp))
            is GateTarget.Page -> if (target.path == contract.sandboxPath) build.index.reply(call) else NOT_FOUND
            is GateTarget.Asset -> build.assets[target.name]?.reply(call) ?: NOT_FOUND
        }
    }

    /** Every account opens the landing; assets take the sandbox page's role. */
    private fun minimumRole(target: GateTarget): Role? = when (target) {
        GateTarget.Landing -> Role.MEMBER
        is GateTarget.Page -> contract.pageAt(target.path)?.minimumRole
        is GateTarget.Asset -> contract.pageAt(contract.sandboxPath)?.minimumRole
    }

    companion object {
        const val SIGN_IN = "/sign-in"
        val NOT_FOUND: Reply get() = Reply.text(404, "Not found.")

        /** Empty, with no Content-Type. */
        val TO_SIGN_IN: Reply get() = Reply.empty(302).withHeader("Location", SIGN_IN)
    }
}
