package com.gahyki.theweb.registration

import com.gahyki.theweb.events.AuthEventSink
import com.gahyki.theweb.http.RouteSpec
import com.gahyki.theweb.http.RouteTable
import com.gahyki.theweb.support.TestApp
import com.gahyki.theweb.support.TestDatabase
import com.gahyki.theweb.support.TestEnv
import com.gahyki.theweb.support.WithOpenBudgets
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test

class RegistrationContextTest {
    private val routes = STEPS.map { "POST /api/auth$it" }

    @Test
    fun `the full context starts with no settings, with the three steps answering that sign-in is off`() {
        TestApp.start().use { app ->
            assertThat(app.settings.signIn).isNull()
            assertThat(app.bean<RouteTable>().routes.map { it.toString() }).containsAll(routes)
            assertThat(app.bean<InviteStore>()).isNotNull()
            for (path in STEPS) {
                val answer = app.client().post("/api/auth$path", mapOf("token" to "a".repeat(32)), mapOf("Origin" to TestEnv.ORIGIN))
                assertThat(answer.status to answer.text).`as`(path).isEqualTo(503 to """{"error":"Sign-in is not configured."}""")
                // Tomcat writes the foundation's "application/json; charset=utf-8" without the space.
                assertThat(answer.header("content-type")).startsWith("application/json").contains("charset=utf-8")
            }
        }
    }

    @Test
    fun `the full context starts with sign-in settings and the real beans, and opens no connection until asked`() {
        TestDatabase.fresh().use { database ->
            TestApp.start(TestEnv.signIn(database)).use { app ->
                assertThat(app.settings.signIn).isNotNull()
                assertThat(app.context.getBeansOfType(RouteSpec::class.java).keys).contains("registerCheckRoute", "registerStartRoute", "registerFinishRoute")
                assertThat(app.context.getBeansOfType(Registration::class.java)).hasSize(1)
                assertThat(app.context.getBeansOfType(AuthEventSink::class.java)).hasSize(1)
                assertThat(app.database.connections).isZero()
            }
        }
    }

    @Test
    fun `an invite for the owner's email is refused on every step even before the owner's account exists`() {
        TestDatabase.fresh().use { database ->
            RegistrationHarness(database, WithOpenBudgets::class.java, withOwner = false).use { harness ->
                for (email in listOf(TestEnv.OWNER_EMAIL, TestEnv.OWNER_EMAIL.uppercase())) {
                    val token = harness.plant(email)
                    for (path in STEPS) {
                        val body = when (path) {
                            "/register/finish" -> mapOf("token" to token, "password" to MEMBER_PASSWORD, "code" to "123456") + NAMES
                            "/register/start" -> mapOf("token" to token) + NAMES
                            else -> mapOf("token" to token)
                        }
                        assertThat(RegistrationHarness.codeOf(harness.post(path, body))).`as`("$email $path").isEqualTo("INVALID_INVITE")
                    }
                }
                assertThat(harness.database.jdbc.sql("""select count(*) from "user"""").query(Int::class.java).single()).isZero()
            }
        }
    }
}
