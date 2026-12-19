package com.gahyki.theweb.auth

import com.gahyki.theweb.events.AuthEventSink
import com.gahyki.theweb.http.RouteTable
import com.gahyki.theweb.support.TestApp
import com.gahyki.theweb.support.TestDatabase
import com.gahyki.theweb.support.TestEnv
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test

class SignInContextTest {
    private val routes = listOf(
        "POST /api/auth/sign-in/email",
        "POST /api/auth/sign-out",
        "GET /api/auth/get-session",
        "POST /api/auth/two-factor/verify-totp",
        "POST /api/auth/two-factor/verify-backup-code",
        "POST /api/auth/account/name",
        "POST /api/auth/account/delete",
    )

    @Test
    fun `the full context starts with no settings, with the real sign-in log and routes that answer 503`() {
        TestApp.start().use { app ->
            assertThat(app.bean<AuthEventSink>()).isInstanceOf(SignInLog::class.java)
            assertThat(app.bean<RouteTable>().routes.map { it.toString() }).containsAll(routes)
            for (route in routes) {
                val (method, path) = route.split(' ')
                val answer = if (method == "GET") app.client().get(path) else app.client().post(path, emptyMap<String, Any>(), mapOf("Origin" to TestEnv.ORIGIN))
                assertThat(answer.status).`as`(route).isEqualTo(503)
                assertThat(answer.text).isEqualTo("""{"error":"Sign-in is not configured."}""")
            }
        }
    }

    @Test
    fun `the full context starts with sign-in settings and reaches no database until a request needs it`() {
        TestDatabase.fresh().use { database ->
            TestApp.start(TestEnv.signIn(database)).use { app ->
                assertThat(app.bean<AuthEventSink>()).isInstanceOf(SignInLog::class.java)
                assertThat(app.context.getBeansOfType(AuthEventSink::class.java)).hasSize(1)
                assertThat(app.database.connections).isZero()
                assertThat(app.client().get("/api/auth/get-session").text).isEqualTo("null")
                assertThat(app.database.connections).isZero()
                val answer = app.client().post("/api/auth/sign-in/email", mapOf("email" to "nobody@example.com", "password" to "x"), mapOf("Origin" to TestEnv.ORIGIN))
                assertThat(answer.status).isEqualTo(401)
                assertThat(app.database.connections).isPositive()
            }
        }
    }
}
