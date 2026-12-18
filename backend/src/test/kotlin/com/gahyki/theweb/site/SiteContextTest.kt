package com.gahyki.theweb.site

import com.gahyki.theweb.gate.AppGate
import com.gahyki.theweb.http.GateRoute
import com.gahyki.theweb.http.RouteTable
import com.gahyki.theweb.mail.Mailer
import com.gahyki.theweb.support.TestApp
import com.gahyki.theweb.support.TestDatabase
import com.gahyki.theweb.support.TestEnv
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test

/** The full context starts with the site's beans in place of the foundation's stand-ins, whatever the settings. */
class SiteContextTest {
    private fun assertSiteBeans(app: TestApp, smtp: Boolean) {
        val mailers = app.context.getBeansOfType(Mailer::class.java)
        assertThat(mailers.keys).containsExactly("siteMailer")
        assertThat(mailers.values.single()).isInstanceOf(SiteMailer::class.java)
        assertThat(mailers.values.single().configured).isEqualTo(smtp)
        assertThat(app.context.getBeansOfType(GateRoute::class.java).values.single()).isInstanceOf(AppGate::class.java)
        assertThat(app.context.getBeansOfType(GithubUpstream::class.java).values.single()).isInstanceOf(JdkGithubUpstream::class.java)
        val paths = app.bean<RouteTable>().routes.map { it.toString() }
        assertThat(paths).contains("GET /api/age", "GET /api/github", "POST /api/contact", "GET /api/me", "GET /api/health")
    }

    @Test
    fun `starts with no settings`() {
        TestApp.start().use { app ->
            assertSiteBeans(app, smtp = false)
            assertThat(app.client().get("/api/me").text).isEqualTo("""{"error":"Sign-in is not configured.","code":"not_configured"}""")
            assertThat(app.raw().request("GET", "/").text).isEqualTo("Sign-in is unavailable.")
            assertThat(app.client().get("/api/age").status).isEqualTo(503)
        }
    }

    @Test
    fun `starts with SMTP settings`() {
        TestApp.start(smtpEnv(2525)).use { app ->
            assertSiteBeans(app, smtp = true)
            assertThat(app.client().get("/api/health").status).isEqualTo(200)
        }
    }

    @Test
    fun `starts with sign-in settings`() {
        TestDatabase.fresh().use { database ->
            TestApp.start(TestEnv.signIn(database)).use { app ->
                assertSiteBeans(app, smtp = false)
                app.database.reset()
                assertThat(app.client().get("/api/me").status).isEqualTo(401)
                assertThat(app.raw().request("GET", "/").status).isEqualTo(302)
                assertThat(app.database.connections).isZero()
            }
        }
    }
}
