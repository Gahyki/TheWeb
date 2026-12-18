package com.gahyki.theweb.integration

import com.gahyki.theweb.cli.Cli
import com.gahyki.theweb.cli.Typed
import com.gahyki.theweb.crypto.Totp
import com.gahyki.theweb.support.Fixtures
import com.gahyki.theweb.support.MutableClock
import com.gahyki.theweb.support.TestApp
import com.gahyki.theweb.support.TestDatabase
import com.gahyki.theweb.support.TestEnv
import com.gahyki.theweb.support.TotpHelper.codeAt
import com.gahyki.theweb.support.WithOpenBudgets
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test

/**
 * owner:invite and owner:role run as the owner runs them, with no Spring context: the CLI opens
 * registration's invite store on its own, and the invite it prints registers over HTTP.
 */
class CliInviteTest {
    @Test
    fun `an invite from owner invite registers a premium account, and owner role makes it a member`() {
        TestDatabase.fresh().use { database ->
            TestApp.start(TestEnv.signIn(database, mapOf("TRUST_PROXY_HOPS" to "1")), WithOpenBudgets::class.java).use { app ->
                val clock: MutableClock = app.bean()
                Fixtures(database.jdbc).owner()
                val env = mapOf(
                    "BETTER_AUTH_URL" to TestEnv.ORIGIN,
                    "BETTER_AUTH_SECRET" to TestEnv.SECRET,
                    "DATABASE_URL" to database.url,
                    "AUTH_OWNER_EMAIL" to TestEnv.OWNER_EMAIL,
                )
                fun cli(vararg args: String): Pair<Int, List<String>> {
                    val prompts = Typed(interactive = false)
                    return Cli(env, prompts, clock).run(args.toList()) to prompts.log.toList()
                }

                val (invited, said) = cli("owner:invite", "invitee@example.com", "premium")
                assertThat(invited).`as`(said.joinToString("\n")).isEqualTo(0)
                assertThat(said.first()).startsWith("Invite for invitee@example.com (premium): works until ")
                val link = said.single { it.trimStart().startsWith("${TestEnv.ORIGIN}/sign-in#invite=") }.trim()
                val token = link.substringAfter("#invite=")
                assertThat(cli("owner:invite", "list").second.single()).contains("invitee@example.com (premium)", "setup started no", "wrong codes 0/5")

                val visitor = Visitor(app.client())
                val uri = visitor.post("/api/auth/register/start", mapOf("token" to token)).text("totpURI")
                val finished = visitor.post(
                    "/api/auth/register/finish",
                    mapOf("token" to token, "password" to "a premium long passphrase", "code" to codeAt(uri, Totp.step(clock.millis()))),
                )
                assertThat(finished.status).`as`(finished.text).isEqualTo(200)
                assertThat(finished.text("role")).isEqualTo("premium")
                assertThat(cli("owner:invite", "list").second).containsExactly("No open invites.")

                val (changed, roleSaid) = cli("owner:role", "invitee@example.com", "member")
                assertThat(changed).isEqualTo(0)
                assertThat(roleSaid).containsExactly(
                    "invitee@example.com is now a member account; it was a premium account. Their sessions stay, and their next page uses the new role.",
                )
                val role = database.jdbc.sql("""select "role" || '/' || "name" from "user" where "email" = 'invitee@example.com'""").query(String::class.java).single()
                assertThat(role).isEqualTo("member/Member")
            }
        }
    }
}
