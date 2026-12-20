package com.gahyki.theweb.config

import com.gahyki.theweb.json.JsonWriter
import com.gahyki.theweb.json.obj
import com.gahyki.theweb.support.LogCapture
import com.gahyki.theweb.support.TestEnv
import com.gahyki.theweb.support.TestKeys
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Test
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset

class SettingsTest {
    private val clock: Clock = Clock.fixed(Instant.parse("2026-12-13T00:00:30Z"), ZoneOffset.UTC)
    private val valid = mapOf(
        "BETTER_AUTH_URL" to TestEnv.ORIGIN,
        "BETTER_AUTH_SECRET" to TestEnv.SECRET,
        "DATABASE_URL" to "postgres://user:pass@127.0.0.1:5432/app",
        "AUTH_OWNER_EMAIL" to TestEnv.OWNER_EMAIL,
    )

    private fun read(env: Map<String, String>) = SettingsReader.read(env, clock)

    private fun load(env: Map<String, String>) = Settings.load(env, clock)

    private fun refusal(env: Map<String, String>, name: String) = read(env).verdicts.first { it.name == name }

    @Test
    fun `all four unset means sign-in is off, not an error`() {
        val settings = load(emptyMap())
        assertThat(settings.signIn).isNull()
        assertThat(settings.signInRefusal).isNull()
    }

    @Test
    fun `a partial setup turns sign-in off and names what is missing`() {
        val settings = load(mapOf("BETTER_AUTH_URL" to "https://example.com"))
        assertThat(settings.signIn).isNull()
        assertThat(settings.signInRefusal).isEqualTo("Missing BETTER_AUTH_SECRET, DATABASE_URL, AUTH_OWNER_EMAIL.")
    }

    @Test
    fun `bad sign-in values turn sign-in off`() {
        val cases = listOf(
            "BETTER_AUTH_URL" to "http://example.com",
            "BETTER_AUTH_URL" to "https://example.com/app",
            "BETTER_AUTH_URL" to "https://example.com?x=1",
            "BETTER_AUTH_URL" to "https://user@example.com",
            "BETTER_AUTH_SECRET" to "too-short",
            "BETTER_AUTH_SECRET" to "better-auth-secret-12345678901234567890",
            "DATABASE_URL" to "postgres://user:pass@db.example.com/app",
            "DATABASE_URL" to "postgres://user:pass@db.example.com/app?sslmode=prefer",
            "DATABASE_URL" to "mysql://user:pass@127.0.0.1/app",
            "DATABASE_URL" to "postgres://user:pass@localhost/app?host=db.example.com",
            "DATABASE_URL" to "postgres://user:pass@127.0.0.1/app?hostaddr=192.0.2.1",
            "DATABASE_URL" to "postgres://user:pass@[::1]/app?port=6543",
            "DATABASE_URL" to "postgres://user:pass@db.localhost/app",
            "DATABASE_URL" to "postgres://user:pass@db.example.com/app?sslmode=require&options=-c%20search_path%3Dx",
            "AUTH_OWNER_EMAIL" to "not-an-email",
            "AUTH_OWNER_EMAIL" to "a@b.c",
        )
        for ((name, value) in cases) {
            val settings = load(valid + (name to value))
            assertThat(settings.signIn).`as`("$name=$value").isNull()
            val verdict = refusal(valid + (name to value), name)
            assertThat(verdict.effect).`as`("$name=$value").isEqualTo(Verdict.Effect.SIGN_IN_OFF)
            assertThat(verdict.toString()).doesNotContain(value.takeIf { it.length > 8 } ?: "\u0000")
        }
    }

    @Test
    fun `http is allowed for localhost and dot-localhost only`() {
        for (url in listOf("http://localhost:5173", "http://127.0.0.1:4173", "http://app.localhost:4176", "http://site.localhost")) {
            assertThat(load(valid + ("BETTER_AUTH_URL" to url)).signIn?.baseUrl).`as`(url).isEqualTo(url)
        }
        for (url in listOf("http://app.localhost.example.com", "http://applocalhost", "http://localhost.example.com", "http://app.gahyki.com")) {
            val settings = load(valid + ("BETTER_AUTH_URL" to url))
            assertThat(settings.signIn).`as`(url).isNull()
            assertThat(settings.signInRefusal).contains("must use https")
        }
        assertThat(load(valid + ("BETTER_AUTH_URL" to "https://App.Example.com:443/")).signIn?.baseUrl).isEqualTo("https://app.example.com")
    }

    @Test
    fun `remote databases get verified TLS with the JDK's trust store, the owner email is normalized`() {
        val settings = load(valid + mapOf(
            "DATABASE_URL" to "postgres://us%40er:p%3Ass@db.example.com/app?sslmode=require&channel_binding=require",
            "AUTH_OWNER_EMAIL" to " Owner@Example.com ",
        ))
        val signIn = settings.signIn!!
        assertThat(signIn.database.properties).containsEntry("sslmode", "verify-full")
            .containsEntry("sslfactory", "org.postgresql.ssl.DefaultJavaSSLFactory")
            .containsEntry("channelBinding", "require")
            .containsEntry("prepareThreshold", "0")
            .containsEntry("logServerErrorDetail", "false")
        assertThat(signIn.database.user).isEqualTo("us@er")
        assertThat(signIn.database.password).isEqualTo("p:ss")
        assertThat(signIn.database.jdbcUrl).isEqualTo("jdbc:postgresql://db.example.com:5432/app")
        assertThat(signIn.ownerEmail).isEqualTo("owner@example.com")
        assertThat(signIn.toString() + signIn.database.toString() + settings.toString()).doesNotContain("p:ss").doesNotContain(TestEnv.SECRET)
    }

    @Test
    fun `H19 BETTER_AUTH_SECRETS or BETTER_AUTH_TRUSTED_ORIGINS turns sign-in off`() {
        for (name in listOf("BETTER_AUTH_SECRETS", "BETTER_AUTH_TRUSTED_ORIGINS")) {
            val settings = load(valid + (name to "1:another-secret-of-thirty-two-characters"))
            assertThat(settings.signIn).`as`(name).isNull()
            assertThat(settings.signInRefusal).contains(name)
            assertThat(refusal(valid + (name to "x"), name).effect).isEqualTo(Verdict.Effect.SIGN_IN_OFF)
        }
        assertThat(load(valid + ("BETTER_AUTH_SECRETS" to "")).signIn).isNotNull()
    }

    @Test
    fun `H21 integers are plain decimal, unset or empty means the default`() {
        for (bad in listOf(" 5 ", "0x10", "1e3", "5.0", "-1", "+5", "\u0665", "99999999999")) {
            assertThatThrownBy { load(mapOf("CONTACT_RATE_LIMIT" to bad)) }.`as`(bad)
                .hasMessage("CONTACT_RATE_LIMIT must be an integer greater than or equal to 1.")
        }
        assertThatThrownBy { load(mapOf("CONTACT_RATE_LIMIT" to "0")) }.isInstanceOf(SettingError::class.java)
        assertThatThrownBy { load(mapOf("TRUST_PROXY_HOPS" to "-1")) }.hasMessage("TRUST_PROXY_HOPS must be an integer greater than or equal to 0.")
        val defaults = load(mapOf("CONTACT_RATE_LIMIT" to "", "CONTACT_RATE_LIMIT_WINDOW_MS" to "", "TRUST_PROXY_HOPS" to ""))
        assertThat(defaults.contactRateLimit).isEqualTo(5)
        assertThat(defaults.contactRateLimitWindowMs).isEqualTo(900_000)
        assertThat(defaults.trustProxyHops).isEqualTo(0)
        assertThat(load(mapOf("CONTACT_RATE_LIMIT" to "007")).contactRateLimit).isEqualTo(7)
    }

    @Test
    fun `H21 PORT and API_PORT refuse empty and junk, HOST refuses empty`() {
        assertThat(load(emptyMap()).port).isEqualTo(3001)
        assertThat(load(mapOf("API_PORT" to "3002")).port).isEqualTo(3002)
        assertThat(load(mapOf("PORT" to "8080", "API_PORT" to "3002")).port).isEqualTo(8080)
        for (bad in listOf("", "0", "65536", " 80", "8o")) {
            assertThatThrownBy { load(mapOf("PORT" to bad)) }.`as`(bad).hasMessage("PORT or API_PORT must be a valid TCP port.")
        }
        assertThatThrownBy { load(mapOf("API_PORT" to "")) }.hasMessage("PORT or API_PORT must be a valid TCP port.")
        assertThat(load(emptyMap()).host).isEqualTo("127.0.0.1")
        assertThatThrownBy { load(mapOf("HOST" to "")) }.hasMessageContaining("HOST must not be empty")
        assertThatThrownBy { load(mapOf("HOST" to "example.com")) }.hasMessageContaining("HOST must be an IP address")
        assertThat(load(mapOf("HOST" to "0.0.0.0")).host).isEqualTo("0.0.0.0")
        assertThat(load(mapOf("HOST" to "::")).host).isEqualTo("::")
    }

    @Test
    fun `H21 TRUST_PROXY_HOPS defaults to 1 on Vercel`() {
        assertThat(load(mapOf("VERCEL" to "1")).trustProxyHops).isEqualTo(1)
        assertThat(load(mapOf("VERCEL" to "1", "TRUST_PROXY_HOPS" to "0")).trustProxyHops).isEqualTo(0)
    }

    @Test
    fun `H21 the time zone is an exact region ID`() {
        assertThat(load(emptyMap()).timeZone.id).isEqualTo("America/Vancouver")
        assertThat(load(mapOf("PROFILE_TIME_ZONE" to "UTC")).timeZone.id).isEqualTo("UTC")
        for (bad in listOf("", "america/vancouver", "Mars/Base", "+08:00", "Z", "GMT+5")) {
            assertThatThrownBy { load(mapOf("PROFILE_TIME_ZONE" to bad)) }.`as`(bad).hasMessageContaining("PROFILE_TIME_ZONE")
        }
    }

    @Test
    fun `H21 birth year and month must both be valid and not in the future`() {
        assertThatThrownBy { load(mapOf("PROFILE_BIRTH_YEAR" to "1999")) }.hasMessageContaining("must be set")
        assertThatThrownBy { load(mapOf("PROFILE_BIRTH_YEAR" to "1999", "PROFILE_BIRTH_MONTH" to "13")) }.hasMessageContaining("valid past year and month")
        assertThatThrownBy { load(mapOf("PROFILE_BIRTH_YEAR" to "1899", "PROFILE_BIRTH_MONTH" to "1")) }.hasMessageContaining("valid past year and month")
        for (bad in listOf("001", " 1", "1\n", "\uff11")) {
            assertThatThrownBy { load(mapOf("PROFILE_BIRTH_YEAR" to "1999", "PROFILE_BIRTH_MONTH" to bad)) }.`as`(bad).hasMessageContaining("must be set")
        }
        assertThatThrownBy { load(mapOf("PROFILE_BIRTH_YEAR" to "2027", "PROFILE_BIRTH_MONTH" to "1")) }.hasMessageContaining("valid past year and month")
        assertThat(load(mapOf("PROFILE_BIRTH_YEAR" to "2026", "PROFILE_BIRTH_MONTH" to "12", "PROFILE_TIME_ZONE" to "UTC")).birthMonth)
            .isEqualTo(BirthMonth(2026, 12))
        // Twelve hours behind UTC it is still 2026-12-12; a birth month of 2026-12 is not in the future there either.
        assertThat(load(mapOf("PROFILE_BIRTH_YEAR" to "1999", "PROFILE_BIRTH_MONTH" to "08")).birthMonth).isEqualTo(BirthMonth(1999, 8))
        assertThat(load(mapOf("PROFILE_BIRTH_YEAR" to "", "PROFILE_BIRTH_MONTH" to "")).birthMonth).isNull()
    }

    @Test
    fun `H21 GITHUB_USERNAME has GitHub's pattern`() {
        assertThat(load(emptyMap()).githubUsername).isEqualTo("Gahyki")
        for (bad in listOf("", "-x", "x-", "a--b", "a/b", "x".repeat(40))) {
            assertThatThrownBy { load(mapOf("GITHUB_USERNAME" to bad)) }.`as`(bad).hasMessage("GITHUB_USERNAME must be a GitHub user name.")
        }
        assertThat(load(mapOf("GITHUB_USERNAME" to "a-b-c")).githubUsername).isEqualTo("a-b-c")
    }

    @Test
    fun `SMTP is on only when complete, a bad port stops the start only then`() {
        val smtp = mapOf("SMTP_HOST" to "smtp.example.com", "SMTP_PORT" to "587", "SMTP_USER" to "u", "SMTP_PASSWORD" to "p", "CONTACT_FROM" to "from@example.com")
        assertThat(load(smtp).smtp?.secure).isFalse()
        assertThat(load(smtp + ("SMTP_PORT" to "465")).smtp?.secure).isTrue()
        assertThat(load(smtp + ("SMTP_SECURE" to "TRUE")).smtp?.secure).isFalse()
        assertThat(load(smtp - "SMTP_PASSWORD").smtp).isNull()
        assertThat(load(mapOf("SMTP_PORT" to "junk")).smtp).isNull()
        assertThatThrownBy { load(smtp + ("SMTP_PORT" to "0x24b")) }.hasMessage("SMTP_PORT must be a valid TCP port.")
        assertThat(load(emptyMap()).contactTo).isEqualTo("contact@gahyki.com")
        assertThat(load(mapOf("ALERT_TO" to " private@example.com ")).alertTo).isEqualTo("private@example.com")
        assertThat(load(mapOf("CONTACT_TO" to " c@example.com ")).alertTo).isEqualTo("c@example.com")
    }

    @Test
    fun `GITHUB_TOKEN loses tab, LF, CR and space at either end as fetch did, and anything else outside visible ASCII stops the start`() {
        for (padded in listOf("ghp_abc\n", "ghp_abc\r\n", "\tghp_abc ", " \nghp_abc\t\r")) {
            assertThat(load(mapOf("GITHUB_TOKEN" to padded)).githubToken).`as`(padded).isEqualTo("ghp_abc")
        }
        assertThat(load(mapOf("GITHUB_TOKEN" to "")).githubToken).isNull()
        val reason = "GITHUB_TOKEN must be a GitHub token: visible ASCII, with no spaces or control characters inside."
        for (bad in listOf("ghp_a b", "ghp_a\nb", "ghp_a\u0000b", "ghp_a\u007fb", "ghp_\u00e9", "\n", " ", "ghp_a\u000b")) {
            assertThatThrownBy { load(mapOf("GITHUB_TOKEN" to bad)) }.`as`(bad).hasMessage(reason)
            assertThat(refusal(mapOf("GITHUB_TOKEN" to bad), "GITHUB_TOKEN").effect).`as`(bad).isEqualTo(Verdict.Effect.STOPS_START)
        }
    }

    @Test
    fun `CONTACT_FROM, CONTACT_TO and ALERT_TO must each be one address as the mailer parses it, or the start stops`() {
        val smtp = mapOf("SMTP_HOST" to "smtp.example.com", "SMTP_PORT" to "587", "SMTP_USER" to "u", "SMTP_PASSWORD" to "p", "CONTACT_FROM" to "from@example.com")
        for (name in listOf("CONTACT_FROM", "CONTACT_TO", "ALERT_TO")) {
            for (bad in listOf("a@b.example, c@d.example", "a@b.example; c@d.example", "Jason Kim, Site <x@y.example>", "list: a@b.example;", "undisclosed:;", "x", "x@")) {
                val reason = "$name must be one email address, such as contact@gahyki.com; a list or a group isn't sent to."
                assertThatThrownBy { load(smtp + (name to bad)) }.`as`("$name $bad").hasMessage(reason)
                val verdict = refusal(smtp + (name to bad), name)
                assertThat(verdict.effect).`as`("$name $bad").isEqualTo(Verdict.Effect.STOPS_START)
                assertThat(verdict.toString()).doesNotContain(bad)
            }
            for (good in listOf("Site <noreply@example.com>", "x@y.example (Site)", "J. Kim <x@y.example>", "x@y.example")) {
                assertThat(read(smtp + (name to good)).verdicts.first { it.name == name }.state).`as`("$name $good").isEqualTo(Verdict.State.OK)
            }
        }
        // Without SMTP, a set CONTACT_FROM is still checked, and an unset ALERT_TO isn't blamed for CONTACT_TO.
        assertThatThrownBy { load(mapOf("CONTACT_FROM" to "a@b.example, c@d.example")) }.hasMessageContaining("CONTACT_FROM must be one email address")
        val list = read(mapOf("CONTACT_TO" to "a@b.example, c@d.example")).verdicts
        assertThat(list.first { it.name == "CONTACT_TO" }.state).isEqualTo(Verdict.State.REFUSED)
        assertThat(list.first { it.name == "ALERT_TO" }.state).isEqualTo(Verdict.State.UNSET)
    }

    @Test
    fun `H28 a value holding U+FFFD is refused`() {
        assertThatThrownBy { load(mapOf("SMTP_PASSWORD" to "p\ufffdss")) }.hasMessageContaining("SMTP_PASSWORD holds U+FFFD")
        val settings = load(valid + ("BETTER_AUTH_SECRET" to TestEnv.SECRET + "\ufffd"))
        assertThat(settings.signIn).isNull()
        assertThat(settings.signInRefusal).contains("BETTER_AUTH_SECRET holds U+FFFD")
        assertThat(refusal(valid + ("BETTER_AUTH_SECRET" to "\ufffd"), "BETTER_AUTH_SECRET").effect).isEqualTo(Verdict.Effect.SIGN_IN_OFF)
    }

    @Test
    fun `hosts come from ALLOWED_HOSTS, else from BETTER_AUTH_URL and APP_ORIGIN`() {
        val derived = load(valid + ("APP_ORIGIN" to "https://www.gahyki.com, http://127.0.0.1:4175"))
        assertThat(derived.allowedHosts.map { it.toString() }).containsExactly("localhost", "www.gahyki.com", "127.0.0.1")
        val listed = load(mapOf("ALLOWED_HOSTS" to "127.0.0.1, app.gahyki.com:443"))
        assertThat(listed.hostAllowed("127.0.0.1", 3001)).isTrue()
        assertThat(listed.hostAllowed("app.gahyki.com", 443)).isTrue()
        assertThat(listed.hostAllowed("app.gahyki.com", 8443)).isFalse()
        assertThat(listed.hostAllowed("www.gahyki.com", null)).isFalse()
        for (bad in listOf("*.gahyki.com", "App.Gahyki.com", "x:0", "x:99999", "a b")) {
            assertThatThrownBy { load(mapOf("ALLOWED_HOSTS" to bad)) }.`as`(bad).hasMessageContaining("ALLOWED_HOSTS")
        }
    }

    @Test
    fun `verdicts name every variable and never a value`() {
        val env = valid + mapOf("SMTP_PASSWORD" to "hunter2-secret", "CONTACT_RATE_LIMIT" to "x", "GITHUB_TOKEN" to "ghp_secret_token")
        val verdicts = read(env).verdicts
        assertThat(verdicts.map { it.name }).isEqualTo(SettingsReader.NAMES)
        val printed = verdicts.joinToString("\n")
        for (value in env.values) assertThat(printed).doesNotContain(value)
        assertThat(verdicts.first { it.name == "CONTACT_RATE_LIMIT" }.effect).isEqualTo(Verdict.Effect.STOPS_START)
        assertThat(verdicts.first { it.name == "GITHUB_TOKEN" }.state).isEqualTo(Verdict.State.OK)
        assertThat(verdicts.first { it.name == "ALERT_TO" }.state).isEqualTo(Verdict.State.UNSET)
    }

    private val oidc = TestKeys.env(TestEnv.ORIGIN, "archive", "notes")
    private val httpsOidc = TestKeys.env("https://archive.example", "archive")

    private fun clients(vararg entries: Map<String, Any?>) = JsonWriter.write(entries.toList())

    private fun client(id: Any? = "archive", uris: Any? = listOf("https://archive.example/api/auth/callback"), hashes: Any? = listOf(OidcSettings.secretHash(TestKeys.secret("archive")))) =
        obj("id" to id, "redirectUris" to uris, "secretSha256" to hashes)

    @Test
    fun `OpenID Connect is on with both settings and sign-in on, its issuer from BETTER_AUTH_URL`() {
        val settings = load(valid + oidc)
        val on = settings.oidc!!
        assertThat(settings.oidcRefusal).isNull()
        assertThat(on.issuer).isEqualTo("${TestEnv.ORIGIN}/api/oauth2")
        assertThat(on.signingKey.kid).isEqualTo(TestKeys.signing.kid)
        assertThat(on.clients.map { it.id }).containsExactly("archive", "notes")
        assertThat(on.client("archive")!!.redirectUris).containsExactly("${TestEnv.ORIGIN}/archive/callback")
        assertThat(on.client("archive")!!.secretMatches(TestKeys.secret("archive"))).isTrue()
        assertThat(on.client("archive")!!.secretMatches(TestKeys.secret("notes"))).isFalse()
        assertThat(on.client("archive")!!.secretMatches("")).isFalse()
        assertThat(on.client("other")).isNull()
        assertThat(settings.summary()).isEqualTo("Started: sign-in on, contact mail off, age off, GitHub token unset, OpenID Connect on.")
        val verdicts = read(valid + oidc).verdicts.filter { it.name in OidcSettings.NAMES }
        assertThat(verdicts.map { it.toString() }).containsExactly("OIDC_SIGNING_KEY: ok", "OIDC_CLIENTS: ok")
        val printed = settings.toString() + on.toString() + on.clients.joinToString()
        assertThat(printed).doesNotContain(TestKeys.signing.n).doesNotContain("PRIVATE").doesNotContain(OidcSettings.secretHash(TestKeys.secret("archive")))
        // Two hashes let a client's secret change without a gap.
        val rotating = load(valid + ("OIDC_SIGNING_KEY" to TestKeys.signing.pem()) + ("OIDC_CLIENTS" to clients(client(hashes = listOf("old", "new").map { OidcSettings.secretHash(TestKeys.secret(it)) }))))
        assertThat(listOf("old", "new", "other").map { rotating.oidc!!.clients.single().secretMatches(TestKeys.secret(it)) }).containsExactly(true, true, false)
    }

    @Test
    fun `OpenID Connect unset is off with no refusal, and one setting alone names the other`() {
        val unset = load(valid)
        assertThat(listOf(unset.oidc, unset.oidcRefusal)).containsOnlyNulls()
        assertThat(read(valid).verdicts.filter { it.name in OidcSettings.NAMES }.map { it.state }).containsOnly(Verdict.State.UNSET)
        // Empty or only whitespace is unset too, as when a paste didn't take.
        val blanks = listOf("", " ", "\n", " \t\r\n")
        for (blank in blanks) {
            val env = valid + OidcSettings.NAMES.associateWith { blank }
            val settings = load(env)
            assertThat(listOf(settings.oidc, settings.oidcRefusal)).`as`(blank).containsOnlyNulls()
            assertThat(read(env).verdicts.filter { it.name in OidcSettings.NAMES }.map { it.state }).`as`(blank).containsOnly(Verdict.State.UNSET)
        }
        for (name in OidcSettings.NAMES) {
            val other = OidcSettings.NAMES.first { it != name }
            for (env in listOf(valid + (name to oidc[name]!!)) + blanks.map { valid + (name to oidc[name]!!) + (other to it) }) {
                val settings = load(env)
                assertThat(settings.oidc).isNull()
                assertThat(settings.signIn).isNotNull()
                assertThat(settings.oidcRefusal).isEqualTo("Missing $other.")
                assertThat(refusal(env, other).effect).isEqualTo(Verdict.Effect.OIDC_OFF)
                assertThat(refusal(env, name).state).isEqualTo(Verdict.State.OK)
            }
        }
    }

    @Test
    fun `D8 a bad OpenID Connect value turns only OpenID Connect off, naming the variable, never the value`() {
        val hash = OidcSettings.secretHash(TestKeys.secret("archive"))
        val keyCases = listOf(
            "not a key",
            "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
            TestKeys.signing.pem().replace("A", "Ä"),
        )
        val clientCases = listOf(
            "not json",
            "{}",
            "[]",
            "[1]",
            clients(client(), client(id = "notes")) + " x",
            """[{"id":"archive","id":"notes","redirectUris":["https://a.example/cb"],"secretSha256":["$hash"]}]""",
            clients(*Array(11) { client(id = "app-$it") }),
            clients(client() + ("extra" to true)),
            clients(obj("id" to "archive", "redirectUris" to listOf("https://a.example/cb"))),
            clients(client(id = "Archive")),
            clients(client(id = "1archive")),
            clients(client(id = "a".repeat(33))),
            clients(client(id = 7)),
            clients(client(), client()),
            clients(client(uris = emptyList<String>())),
            clients(client(uris = (1..6).map { "https://a.example/cb$it" })),
            clients(client(uris = listOf("https://a.example/cb", "https://a.example/cb"))),
            clients(client(uris = "https://a.example/cb")),
            clients(client(uris = listOf(1))),
            clients(client(uris = listOf("/api/auth/callback"))),
            clients(client(uris = listOf("ftp://a.example/cb"))),
            clients(client(uris = listOf("https:a.example/cb"))),
            clients(client(uris = listOf("https://a.example/cb#x"))),
            clients(client(uris = listOf("https://a.example/cb#"))),
            clients(client(uris = listOf("https://user@a.example/cb"))),
            clients(client(uris = listOf("https://A.example/cb"))),
            clients(client(uris = listOf("HTTPS://a.example/cb"))),
            clients(client(uris = listOf("https://a.example/c b"))),
            clients(client(uris = listOf("https://a.example/é"))),
            clients(client(uris = listOf("https://a_b.example/cb"))),
            clients(client(uris = listOf("https://a.example/" + "x".repeat(495)))),
            clients(client(uris = listOf("http://example.com/cb"))),
            clients(client(hashes = emptyList<String>())),
            clients(client(hashes = listOf(hash, hash))),
            clients(client(hashes = listOf(hash, OidcSettings.secretHash("b"), OidcSettings.secretHash("c")))),
            clients(client(hashes = listOf(hash.dropLast(1)))),
            clients(client(hashes = listOf(hash + "A"))),
            clients(client(hashes = listOf(hash.dropLast(1) + "B"))),
            clients(client(hashes = listOf(hash.replace(hash[3], '+')))),
            clients(client(hashes = listOf(7))),
        )
        val cases = keyCases.map { "OIDC_SIGNING_KEY" to it } + clientCases.map { "OIDC_CLIENTS" to it }
        // No piece of any value: no client id, redirect URI, hash or key.
        val pieces = listOf(
            "archive", "Archive", "notes", "a".repeat(33), "a.example", "callback", TestEnv.ORIGIN,
            hash.dropLast(1), OidcSettings.secretHash("b"), "PRIVATE KEY-----\nMII", "MIIEpAIBAAKCAQEA", TestKeys.signing.pem().lines()[1],
        ) + (0..10).map { "app-$it" }
        for ((name, value) in cases) {
            val env = valid + oidc + (name to value)
            val settings = load(env)
            assertThat(settings.oidc).`as`(value).isNull()
            assertThat(settings.signIn).`as`(value).isNotNull()
            assertThat(settings.oidcRefusal).`as`(value).startsWith(name)
            val verdict = refusal(env, name)
            assertThat(verdict.effect).`as`(value).isEqualTo(Verdict.Effect.OIDC_OFF)
            assertThat(verdict.reason).`as`(value).isEqualTo(settings.oidcRefusal)
            for (piece in pieces + value) assertThat(verdict.toString()).`as`(value).doesNotContain(piece)
        }
        // The longest redirect URI allowed is 512 characters.
        assertThat(load(valid + oidc + ("OIDC_CLIENTS" to clients(client(uris = listOf("https://a.example/" + "x".repeat(494)))))).oidc).isNotNull()
    }

    @Test
    fun `http redirect URIs need a loopback or dot-localhost host, and BETTER_AUTH_URL itself http on one`() {
        fun on(baseUrl: String, uri: String) = load(valid + oidc + ("BETTER_AUTH_URL" to baseUrl) + ("OIDC_CLIENTS" to clients(client(uris = listOf(uri))))).oidc != null
        for (uri in listOf("http://127.0.0.1:4720/api/auth/callback", "http://localhost/cb", "http://[::1]:4722/cb", "http://app.localhost:4723/cb", "https://archive.example/cb?x=1")) {
            assertThat(on("http://app.localhost:4705", uri)).`as`(uri).isTrue()
            assertThat(on(TestEnv.ORIGIN, uri)).`as`(uri).isTrue()
        }
        for (uri in listOf("http://127.0.0.1:4720/api/auth/callback", "http://app.localhost:4723/cb")) {
            assertThat(on("https://app.example.com", uri)).`as`(uri).isFalse()
        }
        for (uri in listOf("http://example.com/cb", "http://127.0.0.2/cb", "http://localhost.example.com/cb")) {
            assertThat(on(TestEnv.ORIGIN, uri)).`as`(uri).isFalse()
        }
        assertThat(on("https://app.example.com", "https://archive.example/api/auth/callback")).isTrue()
        assertThat(load(valid + httpsOidc + ("BETTER_AUTH_URL" to "https://app.example.com")).oidc!!.issuer).isEqualTo("https://app.example.com/api/oauth2")
    }

    @Test
    fun `with sign-in off OpenID Connect is off too, and says why only when it was set`() {
        val off = load(httpsOidc)
        assertThat(listOf(off.signIn, off.oidc)).containsOnlyNulls()
        assertThat(off.oidcRefusal).isEqualTo("It needs sign-in, which is off.")
        assertThat(read(httpsOidc).verdicts.filter { it.name in OidcSettings.NAMES }.map { it.state }).containsOnly(Verdict.State.OK)
        assertThat(load(httpsOidc + ("OIDC_CLIENTS" to "[]")).oidcRefusal).startsWith("OIDC_CLIENTS")
        // With no BETTER_AUTH_URL to go by, an http redirect URI is refused.
        assertThat(load(oidc).oidcRefusal).startsWith("OIDC_CLIENTS client 1: an http redirect URI")
        assertThat(load(valid + oidc + ("BETTER_AUTH_SECRET" to "short")).oidcRefusal).isEqualTo("It needs sign-in, which is off.")
        assertThat(load(emptyMap()).oidcRefusal).isNull()
    }

    @Test
    fun `H28 an OpenID Connect value holding U+FFFD turns only OpenID Connect off`() {
        val env = valid + oidc + ("OIDC_CLIENTS" to oidc["OIDC_CLIENTS"]!! + "\ufffd")
        val settings = load(env)
        assertThat(settings.signIn).isNotNull()
        assertThat(settings.oidc).isNull()
        assertThat(settings.oidcRefusal).contains("OIDC_CLIENTS holds U+FFFD")
        assertThat(refusal(env, "OIDC_CLIENTS").effect).isEqualTo(Verdict.Effect.OIDC_OFF)
        assertThat(refusal(env, "OIDC_SIGNING_KEY").state).isEqualTo(Verdict.State.OK)
        for (name in OidcSettings.NAMES) {
            val other = OidcSettings.NAMES.first { it != name }
            for (blank in listOf("", " ", "\n")) {
                val next = valid + (name to "x\ufffdy") + (other to blank)
                assertThat(load(next).oidcRefusal).`as`(name).contains("$name holds U+FFFD")
                assertThat(refusal(next, name).effect).`as`(name).isEqualTo(Verdict.Effect.OIDC_OFF)
                assertThat(refusal(next, other).state).`as`("$other blank").isEqualTo(Verdict.State.UNSET)
            }
        }
    }

    @Test
    fun `D8 the start log says why OpenID Connect is off at ERROR, with the variable and never the value`() {
        val bad = oidc["OIDC_CLIENTS"]!!.replace("archive", "Archive")
        LogCapture().use { logs ->
            StartupLog(load(valid + oidc + ("OIDC_CLIENTS" to bad))).started()
            assertThat(logs.errors).containsExactly("OpenID Connect is not configured. OIDC_CLIENTS client 1: id must match ^[a-z][a-z0-9-]{0,31}$.")
            assertThat(logs.lines.joinToString("\n")).doesNotContain(bad).doesNotContain("Archive").contains("OpenID Connect off.")
            logs.clear()
            StartupLog(load(valid)).started()
            assertThat(logs.errors).isEmpty()
            assertThat(logs.lines).containsExactly("Started: sign-in on, contact mail off, age off, GitHub token unset, OpenID Connect off.")
            logs.clear()
            StartupLog(load(valid + oidc)).started()
            assertThat(logs.errors).isEmpty()
            assertThat(logs.lines.single()).endsWith("OpenID Connect on.")
        }
    }

    @Test
    fun `the summary names states only`() {
        assertThat(load(valid + ("GITHUB_TOKEN" to "ghp_x")).summary()).isEqualTo("Started: sign-in on, contact mail off, age off, GitHub token set, OpenID Connect off.")
    }

    @Test
    fun `H21 dot-env is read only for a loopback HOST and never overrides the environment`() {
        val file = "# comment\nexport CONTACT_RATE_LIMIT=9\nAPP_ORIGIN=\"http://a.example\"\nGITHUB_USERNAME=abc # note\nnot a line\nHOST=127.0.0.1\n"
        val merged = DotEnv.merge(mapOf("APP_ORIGIN" to "http://env.example"), file)
        assertThat(merged).containsEntry("CONTACT_RATE_LIMIT", "9").containsEntry("APP_ORIGIN", "http://env.example").containsEntry("GITHUB_USERNAME", "abc")
        assertThat(DotEnv.merge(mapOf("HOST" to "0.0.0.0"), file)).doesNotContainKey("CONTACT_RATE_LIMIT")
        assertThat(DotEnv.merge(mapOf("HOST" to "127.0.0.1"), file)).containsKey("CONTACT_RATE_LIMIT")
        assertThatThrownBy { DotEnv.merge(emptyMap(), "HOST=0.0.0.0\n") }.isInstanceOf(SettingError::class.java)
        assertThat(DotEnv.parse("A=\$HOME\nB='x # y'\n")).containsEntry("A", "\$HOME").containsEntry("B", "x # y")
    }
}
