package com.gahyki.theweb.integration

import com.gahyki.theweb.auth.SignInLog
import com.gahyki.theweb.events.AuthEventSink
import com.gahyki.theweb.gate.AppGate
import com.gahyki.theweb.http.GateRoute
import com.gahyki.theweb.mail.Mailer
import com.gahyki.theweb.site.SiteMailer
import com.gahyki.theweb.support.TestApp
import com.gahyki.theweb.support.TestDatabase
import com.gahyki.theweb.support.TestEnv
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test

/** docs/kotlin-backend.md 3.1: one sign-in log, one mailer and one gate, whatever the settings. */
class WiringTest {
    @Test
    fun `the context uses auth's sign-in log, site's mailer and the gate, with sign-in on`() {
        TestDatabase.fresh().use { database ->
            TestApp.start(TestEnv.signIn(database)).use { app ->
                assertThat(app.context.getBeansOfType(AuthEventSink::class.java).values).singleElement().isInstanceOf(SignInLog::class.java)
                assertThat(app.context.getBeansOfType(Mailer::class.java).values).singleElement().isInstanceOf(SiteMailer::class.java)
                assertThat(app.context.getBeansOfType(GateRoute::class.java).values).singleElement().isInstanceOf(AppGate::class.java)
            }
        }
    }

    @Test
    fun `the same beans with no settings at all`() {
        TestApp.start().use { app ->
            assertThat(app.bean<AuthEventSink>()).isInstanceOf(SignInLog::class.java)
            assertThat(app.bean<Mailer>()).isInstanceOf(SiteMailer::class.java)
            assertThat(app.bean<GateRoute>()).isInstanceOf(AppGate::class.java)
        }
    }
}
