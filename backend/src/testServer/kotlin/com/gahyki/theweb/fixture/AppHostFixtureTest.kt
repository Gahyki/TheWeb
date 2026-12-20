package com.gahyki.theweb.fixture

import com.gahyki.theweb.config.OidcSettings
import com.gahyki.theweb.db.Db
import com.gahyki.theweb.json.JsonObject
import com.gahyki.theweb.json.JsonString
import com.gahyki.theweb.json.StrictJson
import com.gahyki.theweb.oidc.OidcHarness
import com.gahyki.theweb.support.Fixtures
import com.gahyki.theweb.support.TestDatabase
import com.gahyki.theweb.support.TestEnv
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import org.springframework.jdbc.datasource.DataSourceTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.PosixFilePermissions

/** What only the Archive's run through TheWeb uses: OpenID Connect settings from the environment, and the role path. */
class AppHostFixtureTest {
    @Test
    fun `OpenID Connect settings in the environment are passed on as they are, and only with neither set is the test app made`(@TempDir dir: Path) {
        val file = dir.resolve("test-app.json")
        val given = OidcHarness.oidcEnv()
        assertThat(oidcSettings(given + ("SMTP_HOST" to "127.0.0.1"), file)).isEqualTo(given)
        // One alone too: the app then names the one missing.
        val clients = given.filterKeys { it == "OIDC_CLIENTS" }
        assertThat(oidcSettings(clients, file)).isEqualTo(clients)
        assertThat(file).doesNotExist()

        val made = oidcSettings(emptyMap(), file)
        assertThat(made.keys).containsExactlyInAnyOrderElementsOf(OidcSettings.NAMES)
        assertThat(PosixFilePermissions.toString(Files.getPosixFilePermissions(file))).isEqualTo("rw-------")
        val testApp = StrictJson.parse(Files.readString(file)) as JsonObject
        fun text(key: String) = (testApp[key] as JsonString).value
        OidcSettings.parseSigningKey(made["OIDC_SIGNING_KEY"]!!)
        val client = OidcSettings.parseClients(made["OIDC_CLIENTS"]!!, localHttp = true).single()
        assertThat(listOf(client.id, client.redirectUris.single())).containsExactly(text("clientId"), text("redirectUri"))
        assertThat(client.id).isEqualTo(TEST_APP)
        assertThat(client.secretMatches(text("secret"))).isTrue()
    }

    @Test
    fun `the role path moves a member or premium account to the other role, and changes nothing else`() {
        TestDatabase.fresh().use { database ->
            val fixtures = Fixtures(database.jdbc)
            val member = fixtures.person("member@example.com")
            fixtures.owner()
            val server = testOnlyServer(Db(database.jdbc, TransactionTemplate(DataSourceTransactionManager(database.dataSource))), emptyMap(), 0)
            server.start()
            try {
                val http = HttpClient.newHttpClient()
                fun post(path: String, body: String) = http.send(
                    HttpRequest.newBuilder(URI("http://127.0.0.1:${server.address.port}$path")).POST(HttpRequest.BodyPublishers.ofString(body)).build(),
                    HttpResponse.BodyHandlers.ofString(),
                )
                fun role() = database.jdbc.sql("""select "role" from "user" where "id" = ?""").param(member.id).query(String::class.java).single()
                val premium = post(ROLE_PATH, """{"email":"member@example.com","role":"premium"}""")
                assertThat(premium.statusCode()).isEqualTo(200)
                assertThat(premium.body()).isEqualTo("""{"email":"member@example.com","role":"premium"}""")
                assertThat(role()).isEqualTo("premium")
                assertThat(post(ROLE_PATH, """{"email":"member@example.com","role":"member"}""").statusCode()).isEqualTo(200)
                assertThat(role()).isEqualTo("member")
                val refused = listOf(
                    """{"email":"member@example.com","role":"owner"}""",
                    """{"email":"${TestEnv.OWNER_EMAIL}","role":"premium"}""",
                    """{"email":"nobody@example.com","role":"premium"}""",
                    "{}",
                )
                for (body in refused) assertThat(post(ROLE_PATH, body).statusCode()).`as`(body).isEqualTo(500)
                assertThat(post("$ROLE_PATH?x=1", """{"email":"member@example.com","role":"premium"}""").statusCode()).isEqualTo(404)
                assertThat(role()).isEqualTo("member")
                assertThat(database.jdbc.sql("""select "role" from "user" where "email" = ?""").param(TestEnv.OWNER_EMAIL).query(String::class.java).single()).isEqualTo("owner")
            } finally {
                server.stop(0)
            }
        }
    }
}
