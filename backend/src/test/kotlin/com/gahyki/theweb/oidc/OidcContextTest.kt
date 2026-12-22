package com.gahyki.theweb.oidc

import com.gahyki.theweb.http.RouteTable
import com.gahyki.theweb.support.Answer
import com.gahyki.theweb.support.TestApp
import com.gahyki.theweb.support.TestDatabase
import com.gahyki.theweb.support.TestEnv
import com.gahyki.theweb.support.TestKeys
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test

/** The six routes are always in the context; while OpenID Connect is off each answers exactly as an unknown /api path. */
class OidcContextTest {
    private val routes = listOf(
        "GET /api/oauth2/.well-known/openid-configuration",
        "GET /api/oauth2/jwks",
        "GET /api/oauth2/authorize",
        "POST /api/oauth2/token",
        "GET /api/oauth2/userinfo",
        "POST /api/oauth2/revoke",
    )

    private val form = mapOf("Content-Type" to "application/x-www-form-urlencoded", "Authorization" to "Basic YXJjaGl2ZTpzZWNyZXQ=")

    /** Status, body and every header but Date. */
    private fun shape(answer: Answer) = Triple(answer.status, answer.text, answer.headers - "date" - "content-length")

    private fun assertAbsent(app: TestApp) {
        val client = app.client()
        assertThat(app.bean<RouteTable>().routes.map { it.toString() }).containsAll(routes)
        val unknownGet = shape(client.get("/api/oauth2/nope"))
        val unknownPost = shape(client.send("POST", "/api/oauth2/nope", "grant_type=x".toByteArray(), form))
        assertThat(unknownGet.first).isEqualTo(404)
        assertThat(unknownGet.second).isEqualTo("""{"error":"Not found."}""")
        for (route in routes) {
            val (method, path) = route.split(' ')
            if (method == "GET") {
                assertThat(shape(client.get("$path?client_id=archive", mapOf("Authorization" to "Bearer ${"A".repeat(43)}")))).`as`(route).isEqualTo(unknownGet)
                assertThat(client.head(path).status).`as`(route).isEqualTo(404)
            } else {
                assertThat(shape(client.send("POST", path, "grant_type=x".toByteArray(), form))).`as`(route).isEqualTo(unknownPost)
                // Off is checked before the body and the Host: these would be 415 and 400 on a route that is on.
                assertThat(shape(client.send("POST", path, "{}".toByteArray(), mapOf("Content-Type" to "application/json")))).`as`(route).isEqualTo(
                    shape(client.send("POST", "/api/oauth2/nope", "{}".toByteArray(), mapOf("Content-Type" to "application/json"))),
                )
                assertThat(app.raw().request("POST", path, listOf("Host: evil.example", "Content-Type: application/x-www-form-urlencoded"), "a=b".toByteArray()).status)
                    .`as`(route).isEqualTo(404)
            }
        }
    }

    @Test
    fun `with no settings at all the routes are defined and absent`() {
        TestApp.start().use { app ->
            assertThat(app.settings.oidc).isNull()
            assertAbsent(app)
        }
    }

    @Test
    fun `with OpenID Connect set but sign-in off they are absent`() {
        TestApp.start(TestKeys.env("https://rp.example", "archive")).use { app ->
            assertThat(app.settings.oidc).isNull()
            assertThat(app.settings.oidcRefusal).isEqualTo("It needs sign-in, which is off.")
            assertAbsent(app)
        }
    }

    @Test
    fun `with sign-in on, they are absent while either setting is unset or bad, and reach no database`() {
        TestDatabase.fresh().use { database ->
            val cases = listOf(
                emptyMap(),
                mapOf("OIDC_SIGNING_KEY" to TestKeys.signing.pem()),
                TestKeys.env("https://rp.example", "archive") + ("OIDC_CLIENTS" to "[]"),
                TestKeys.env("https://rp.example", "archive") + ("OIDC_SIGNING_KEY" to "not a key"),
            )
            for (env in cases) {
                TestApp.start(TestEnv.signIn(database, env)).use { app ->
                    assertThat(app.settings.signIn).isNotNull()
                    assertThat(app.settings.oidc).`as`(env.keys.toString()).isNull()
                    app.database.reset()
                    assertAbsent(app)
                    assertThat(app.database.connections).isZero()
                }
            }
        }
    }

    @Test
    fun `with OpenID Connect on, discovery holds exactly what a client library reads, and it and the keys answer with no database call and no limit, and HEAD on authorize is 404`() {
        TestDatabase.fresh().use { database ->
            TestApp.start(TestEnv.signIn(database, OidcHarness.oidcEnv())).use { app ->
                app.database.reset()
                val discovery = app.client().get("/api/oauth2/.well-known/openid-configuration")
                assertThat(discovery.status).isEqualTo(200)
                val issuer = "${TestEnv.ORIGIN}/api/oauth2"
                assertThat(discovery.text).isEqualTo(
                    """{"issuer":"$issuer","authorization_endpoint":"$issuer/authorize","token_endpoint":"$issuer/token",""" +
                        """"userinfo_endpoint":"$issuer/userinfo","jwks_uri":"$issuer/jwks","revocation_endpoint":"$issuer/revoke",""" +
                        """"response_types_supported":["code"],"response_modes_supported":["query"],"grant_types_supported":["authorization_code","refresh_token"],""" +
                        """"subject_types_supported":["public"],"id_token_signing_alg_values_supported":["RS256"],"scopes_supported":["openid","email","profile"],""" +
                        """"token_endpoint_auth_methods_supported":["client_secret_basic"],"revocation_endpoint_auth_methods_supported":["client_secret_basic"],""" +
                        """"code_challenge_methods_supported":["S256"],""" +
                        """"claims_supported":["iss","sub","aud","iat","exp","auth_time","nonce","email","email_verified","given_name","family_name","role"],""" +
                        """"authorization_response_iss_parameter_supported":true,"request_parameter_supported":false,"request_uri_parameter_supported":false}""",
                )
                assertThat(app.client().get("/api/oauth2/jwks").status).isEqualTo(200)
                assertThat(app.client().head("/api/oauth2/jwks").status).isEqualTo(200)
                // From one address, many more calls than any limit takes.
                val client = app.client()
                val many = (1..150).flatMap { listOf(client.get("/api/oauth2/.well-known/openid-configuration"), client.get("/api/oauth2/jwks")) }
                assertThat(many.map { it.status }).hasSize(300).containsOnly(200)
                val head = app.client().head("/api/oauth2/authorize?" + "client_id=archive")
                assertThat(head.status).isEqualTo(404)
                assertThat(app.database.connections).isZero()
                assertThat(app.client().get("/api/oauth2").status).isEqualTo(404)
                assertThat(app.client().get("/api/oauth2/").status).isEqualTo(404)
                assertThat(app.client().get("/api/oauth2/jwks/").status).isEqualTo(404)
                assertThat(app.client().get("/api/oauth2/JWKS").status).isEqualTo(404)
            }
        }
    }
}
