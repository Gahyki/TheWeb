package com.gahyki.theweb.config

import com.gahyki.theweb.events.AuthEventSink
import com.gahyki.theweb.http.GateRoute
import com.gahyki.theweb.mail.Mailer
import com.gahyki.theweb.support.TestApp
import com.gahyki.theweb.support.TestDatabase
import com.gahyki.theweb.support.TestEnv
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Test
import javax.sql.DataSource

class ContextStartTest {
    @Test
    fun `the full context starts with no settings, and its data source refuses connections`() {
        TestApp.start().use { app ->
            assertThat(app.settings.signIn).isNull()
            assertThat(app.bean<Mailer>().configured).isFalse()
            assertThat(app.context.getBeansOfType(AuthEventSink::class.java)).hasSize(1)
            assertThat(app.context.getBeansOfType(GateRoute::class.java)).hasSize(1)
            assertThatThrownBy { app.bean<DataSource>().connection.close() }.hasMessageContaining("Sign-in is not configured.")
            assertThat(app.client().get("/api/health").status).isEqualTo(200)
        }
    }

    @Test
    fun `the full context starts with sign-in settings and opens no connection until asked`() {
        TestDatabase.fresh().use { database ->
            TestApp.start(TestEnv.signIn(database)).use { app ->
                assertThat(app.settings.signIn).isNotNull()
                assertThat(app.database.connections).isZero()
                assertThat(app.client().get("/api/health").status).isEqualTo(200)
                assertThat(app.database.connections).isZero()
                app.bean<DataSource>().connection.use { assertThat(it.isValid(2)).isTrue() }
            }
        }
    }
}
