package com.gahyki.theweb.fixture

import com.gahyki.theweb.config.OidcSettings
import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.crypto.Base32Text
import com.gahyki.theweb.crypto.Hex
import com.gahyki.theweb.crypto.SecretBox
import com.gahyki.theweb.crypto.SigningKey
import com.gahyki.theweb.crypto.Totp
import com.gahyki.theweb.http.FormCodec
import com.gahyki.theweb.json.JsonArray
import com.gahyki.theweb.json.JsonBool
import com.gahyki.theweb.json.JsonObject
import com.gahyki.theweb.json.JsonString
import com.gahyki.theweb.json.JsonWriter
import com.gahyki.theweb.json.StrictJson
import com.gahyki.theweb.json.obj
import com.gahyki.theweb.oidc.OidcHarness
import com.gahyki.theweb.oidc.TokenRoutes
import com.gahyki.theweb.site.SmtpStub
import com.gahyki.theweb.site.TestTls
import com.gahyki.theweb.support.Answer
import jakarta.mail.Session
import jakarta.mail.internet.InternetAddress
import jakarta.mail.internet.MimeMessage
import java.io.ByteArrayInputStream
import java.net.CookieManager
import java.net.CookiePolicy
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.file.Files
import java.nio.file.Path
import java.security.SecureRandom
import java.time.Clock
import java.security.interfaces.RSAPublicKey
import java.time.Duration
import java.util.Base64
import java.util.Properties
import java.util.concurrent.TimeUnit

/**
 * The native smoke run: a fresh database with the owner and an invite, an SMTP stub that wants STARTTLS,
 * then the given command serves the app on SMOKE_PORT (default 3002) with these settings in its
 * environment, and the run goes through register, sign-in, a code, /api/me, the gate, OpenID Connect
 * (discovery, keys, authorize, token, the ID token's RS256 signature, userinfo, refresh and revoke),
 * health, contact, and last the account's name and deletion. The OpenID Connect key and client secret are
 * made here and passed like every other setting, never printed. The stub's trust store is SMOKE_DIR/trust.p12
 * (password smoke-run-only); the command passes it to the app with -Djavax.net.ssl.trustStore. Default
 * budgets, as in production. No LANG is passed, so the image's own decoding of the environment is the one tested.
 */
object Smoke {
    private const val MEMBER = "smoke-member@example.com"

    /** Guards nothing: the certificate is made for one run and thrown away. */
    private const val TRUST_PASSWORD = "smoke-run-only"

    /** Non-ASCII, as a setting may be: a value that didn't decode as UTF-8 would stop the start (H28). */
    private const val FROM_NAME = "Smöke Rün"

    /** The run's OpenID Connect client; its callback is only read from authorize's answer, never fetched. */
    private const val CLIENT = "smoke"
    private const val CALLBACK = "https://smoke.example/callback"

    fun run(args: List<String>): Int {
        if (args.size < 2 || args[0] != "--") {
            System.err.println("Usage: AppHostFixtureKt smoke -- <command that serves the app>")
            return 2
        }
        // The fixture passes FROM_NAME on in the command's environment, in its own locale's charset.
        if (System.getProperty("sun.jnu.encoding") != "UTF-8") {
            System.err.println("smoke: run the fixture under a UTF-8 locale (for example LANG=C.UTF-8).")
            return 2
        }
        val port = System.getenv("SMOKE_PORT")?.toInt() ?: API_PORT
        val dir = System.getenv("SMOKE_DIR")?.let { Path.of(it) } ?: Files.createTempDirectory("theweb-smoke")
        Files.createDirectories(dir)
        val app = "http://app.localhost:$port"
        val site = "http://site.localhost:$port"
        FixtureDatabase.fresh().use { database ->
            val secret = Hex.encode(ByteArray(32).also(SecureRandom()::nextBytes))
            val box = SecretBox(secret)
            val accounts = Accounts(database.db, box)
            accounts.createOwner(OWNER_EMAIL)
            val invite = inviteBook(database.db).create(OWNER_EMAIL, MEMBER, Role.MEMBER, Clock.systemUTC().instant())
            val smtpPassword = accounts.newPassword()
            val signing = SigningKey.generate()
            val clientSecret = SigningKey.base64Url(ByteArray(32).also(SecureRandom()::nextBytes))
            TestTls.loopback.exportTrust(dir.resolve("trust.p12"), TRUST_PASSWORD)
            SmtpStub(SmtpStub.Mode.STARTTLS, login = "smoke" to smtpPassword).use { stub ->
                val env = mapOf(
                    "HOST" to "127.0.0.1",
                    "PORT" to port.toString(),
                    "BETTER_AUTH_URL" to app,
                    "BETTER_AUTH_SECRET" to secret,
                    "DATABASE_URL" to database.database.url,
                    "AUTH_OWNER_EMAIL" to OWNER_EMAIL,
                    "APP_ORIGIN" to site,
                    "ALLOWED_HOSTS" to "127.0.0.1",
                    "TRUST_PROXY_HOPS" to "0",
                    "SMTP_HOST" to "127.0.0.1",
                    "SMTP_PORT" to stub.port.toString(),
                    "SMTP_USER" to "smoke",
                    "SMTP_PASSWORD" to smtpPassword,
                    "SMTP_SECURE" to "false",
                    "CONTACT_FROM" to "$FROM_NAME <smoke@example.com>",
                    "CONTACT_TO" to "contact@example.com",
                    "OIDC_SIGNING_KEY" to signing.pem(),
                    "OIDC_CLIENTS" to JsonWriter.write(listOf(obj("id" to CLIENT, "redirectUris" to listOf(CALLBACK), "secretSha256" to listOf(OidcSettings.secretHash(clientSecret))))),
                )
                val process = ProcessBuilder(args.drop(1)).inheritIO().also { it.environment().putAll(env) }.start()
                try {
                    val oidc = Oidc("$app/api/oauth2", signing.kid, clientSecret)
                    return Steps("http://127.0.0.1:$port", app, site, stub, process, oidc).run(invite.token, accounts.newPassword())
                } finally {
                    process.destroy()
                    if (!process.waitFor(30, TimeUnit.SECONDS)) process.destroyForcibly()
                }
            }
        }
    }

    /** What the app's OpenID Connect settings hold, for checking its answers. */
    private class Oidc(val issuer: String, val kid: String, val clientSecret: String)

    private class Steps(val base: String, val app: String, val site: String, val stub: SmtpStub, val process: Process, val oidc: Oidc) {
        val client: HttpClient = HttpClient.newBuilder()
            .cookieHandler(CookieManager(null, CookiePolicy.ACCEPT_ALL))
            .followRedirects(HttpClient.Redirect.NEVER)
            .connectTimeout(Duration.ofSeconds(5))
            .build()
        var failed = 0

        fun run(token: String, password: String): Int {
            if (!waitForHealth()) {
                println("smoke: the app didn't answer /api/health")
                return 1
            }
            step("health and Date") {
                val reply = get("/api/health")
                expect(reply.statusCode() == 200 && reply.body() == "{\"status\":\"ok\"}", "health answered ${reply.statusCode()}")
                expect(reply.headers().firstValue("date").isPresent, "no Date header")
            }
            step("Tomcat's own 431 and 400, and UTF-8 header bytes") {
                val tooLarge = raw("GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Long: ${"h".repeat(17 * 1024)}\r\n\r\n")
                expect(tooLarge.startsWith("HTTP/1.1 431") && "x-content-type-options: nosniff" in tooLarge.lowercase(), "a 17 KiB head got ${tooLarge.lineSequence().first()}")
                val coding = raw("GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: gzip\r\n\r\n")
                expect(coding.startsWith("HTTP/1.1 400"), "an unknown transfer coding got ${coding.lineSequence().first()}")
                val utf8 = raw("GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nCookie: city=Straße\r\nUser-Agent: caf€\r\nConnection: close\r\n\r\n")
                expect(utf8.startsWith("HTTP/1.1 200"), "UTF-8 header bytes got ${utf8.lineSequence().first()}")
            }
            var totpURI = ""
            step("register") {
                val names = obj("firstName" to MEMBER_FIRST_NAME, "lastName" to MEMBER_LAST_NAME)
                expect(post("/api/auth/register/check", obj("token" to token)).json()["email"] == JsonString(MEMBER), "check")
                totpURI = (post("/api/auth/register/start", obj("token" to token) + names).json()["totpURI"] as JsonString).value
                val finish = post("/api/auth/register/finish", obj("token" to token, "password" to password, "code" to Accounts.previousCode(totpURI)) + names)
                expect((finish.json()["backupCodes"] as? JsonArray)?.items?.size == 10, "finish")
            }
            step("sign-in and code") {
                val signIn = post("/api/auth/sign-in/email", obj("email" to MEMBER, "password" to password))
                expect(signIn.json()["twoFactorRedirect"] == JsonBool(true), "sign-in")
                val secret = URI(totpURI).rawQuery.split('&').first { it.startsWith("secret=") }.removePrefix("secret=")
                val code = Totp.code(Base32Text.decode(secret), Totp.step(Accounts.clearOfStepEnd()))
                post("/api/auth/two-factor/verify-totp", obj("code" to code))
            }
            step("/api/me") {
                val me = get("/api/me")
                expect(me.statusCode() == 200, "answered ${me.statusCode()}")
                expect(me.json()["role"] == JsonString("member"), "role")
                expect(me.json()["firstName"] == JsonString(MEMBER_FIRST_NAME) && me.json()["lastName"] == JsonString(MEMBER_LAST_NAME), "names")
            }
            step("the gate's / and /sandbox") {
                for (path in listOf("/", "/sandbox")) {
                    val page = get(path)
                    expect(page.statusCode() == 200, "$path answered ${page.statusCode()}")
                    expect(page.headers().firstValue("content-type").orElse("").startsWith("text/html"), "$path type")
                }
            }
            openIdConnect()
            step("contact 415 and 403") {
                expect(send("/api/contact", "text/plain", "not json", site).statusCode() == 415, "415")
                expect(send("/api/contact", "application/json", contactBody(), "https://evil.example").statusCode() == 403, "403")
            }
            step("contact 202 through STARTTLS") {
                val reply = send("/api/contact", "application/json", contactBody(), site)
                if (reply.statusCode() != 202) {
                    val why = stub.failures.joinToString("; ").ifEmpty { "no TLS failure at the stub" }
                    throw IllegalStateException("contact answered ${reply.statusCode()} ($why)")
                }
                val deadline = System.nanoTime() + Duration.ofSeconds(20).toNanos()
                while (stub.received.isEmpty() && System.nanoTime() < deadline) Thread.sleep(100)
                val message = stub.received.firstOrNull { it.data.contains("Smoke Run") }?.data ?: throw IllegalStateException("the stub received no message")
                val from = MimeMessage(Session.getInstance(Properties()), ByteArrayInputStream(message.toByteArray(Charsets.UTF_8))).from
                val name = (from?.singleOrNull() as? InternetAddress)?.personal
                expect(name == FROM_NAME, "the message is from ${name?.let { "\"$it\"" } ?: "no name"}, not CONTACT_FROM's")
            }
            // Last: it ends the member and its session.
            step("the account's name, then its deletion") {
                post("/api/auth/account/name", obj("firstName" to "Smöke", "lastName" to MEMBER_LAST_NAME))
                expect(get("/api/me").json()["firstName"] == JsonString("Smöke"), "the name wasn't saved")
                post("/api/auth/account/delete", obj("confirm" to "delete"))
                expect(get("/api/me").statusCode() == 401, "still signed in after the deletion")
            }
            println(if (failed == 0) "smoke: passed" else "smoke: $failed step(s) failed")
            return if (failed == 0) 0 else 1
        }

        /** The member's session, signed in above, through an app's whole sign-in; authorize's redirect is read, not followed. */
        private fun openIdConnect() {
            val random = SecureRandom()
            fun fresh() = SigningKey.base64Url(ByteArray(32).also(random::nextBytes))
            val (state, nonce, verifier) = Triple(fresh(), fresh(), fresh())
            var key: RSAPublicKey? = null
            var code = ""
            var tokens = JsonObject(LinkedHashMap())
            step("OpenID Connect discovery and keys") {
                val discovery = get("/api/oauth2/.well-known/openid-configuration")
                expect(discovery.statusCode() == 200, "discovery answered ${discovery.statusCode()}")
                expect(discovery.json()["issuer"] == JsonString(oidc.issuer), "the issuer isn't BETTER_AUTH_URL's")
                expect(discovery.json()["jwks_uri"] == JsonString("${oidc.issuer}/jwks"), "jwks_uri")
                val jwks = get("/api/oauth2/jwks")
                expect(jwks.statusCode() == 200, "the keys answered ${jwks.statusCode()}")
                val jwk = (jwks.json()["keys"] as JsonArray).items.single() as JsonObject
                expect(jwk["kid"] == JsonString(oidc.kid) && jwk["alg"] == JsonString("RS256"), "the key isn't OIDC_SIGNING_KEY's")
                key = OidcHarness.publicKey(Answer(jwks.statusCode(), emptyMap(), jwks.body().toByteArray()))
            }
            step("OpenID Connect authorize, signed in") {
                val query = listOf(
                    "response_type" to "code",
                    "client_id" to CLIENT,
                    "redirect_uri" to CALLBACK,
                    "scope" to "openid email",
                    "state" to state,
                    "nonce" to nonce,
                    "code_challenge" to TokenRoutes.s256(verifier),
                    "code_challenge_method" to "S256",
                )
                val reply = get("/api/oauth2/authorize?" + FormCodec.encode(query))
                val location = reply.headers().firstValue("location").orElse("")
                expect(reply.statusCode() == 302 && location.startsWith("$CALLBACK?"), "authorize answered ${reply.statusCode()}, not a redirect to the client")
                val back = (FormCodec.decode(location.substringAfter('?')) as FormCodec.Result.Ok).fields
                expect(back["error"] == null, "authorize answered ${back["error"]}")
                expect(back["state"] == state && back["iss"] == oidc.issuer, "the state or iss")
                code = back["code"] ?: throw IllegalStateException("no code")
            }
            step("OpenID Connect token, with client_secret_basic") {
                val reply = oauth("/api/oauth2/token", listOf("grant_type" to "authorization_code", "code" to code, "redirect_uri" to CALLBACK, "code_verifier" to verifier))
                expect(reply.statusCode() == 200, "token answered ${reply.statusCode()}${errorOf(reply)}")
                expect(reply.headers().firstValue("cache-control").orElse("") == "no-store" && reply.headers().firstValue("pragma").orElse("") == "no-cache", "token's caching headers")
                tokens = reply.json()
            }
            step("the ID token's RS256 signature and claims, checked in the JVM") {
                val jwt = OidcHarness.readJwt((tokens["id_token"] as JsonString).value, key ?: throw IllegalStateException("no key"))
                expect(jwt.header == """{"alg":"RS256","kid":"${oidc.kid}","typ":"JWT"}""", "the header")
                expect(jwt.signatureValid, "the signature")
                val claims = jwt.claims
                expect(claims["iss"] == JsonString(oidc.issuer) && claims["aud"] == JsonString(CLIENT) && claims["nonce"] == JsonString(nonce), "iss, aud or nonce")
                expect(claims["email"] == JsonString(MEMBER) && claims["email_verified"] == JsonBool(true) && claims["role"] == JsonString("member"), "the account's claims")
            }
            var access = (tokens["access_token"] as? JsonString)?.value.orEmpty()
            var refresh = (tokens["refresh_token"] as? JsonString)?.value.orEmpty()
            step("OpenID Connect userinfo") {
                val reply = bearer("/api/oauth2/userinfo", access)
                expect(reply.statusCode() == 200, "userinfo answered ${reply.statusCode()}")
                expect(reply.json()["email"] == JsonString(MEMBER) && reply.json()["role"] == JsonString("member"), "userinfo's claims")
            }
            step("OpenID Connect refresh") {
                val reply = oauth("/api/oauth2/token", listOf("grant_type" to "refresh_token", "refresh_token" to refresh))
                expect(reply.statusCode() == 200, "refresh answered ${reply.statusCode()}${errorOf(reply)}")
                val next = (reply.json()["refresh_token"] as JsonString).value
                expect(next != refresh, "the refresh token didn't rotate")
                access = (reply.json()["access_token"] as JsonString).value
                refresh = next
                expect(bearer("/api/oauth2/userinfo", access).statusCode() == 200, "the new access token")
            }
            step("OpenID Connect revoke") {
                val reply = oauth("/api/oauth2/revoke", listOf("token" to refresh))
                expect(reply.statusCode() == 200, "revoke answered ${reply.statusCode()}${errorOf(reply)}")
                val again = oauth("/api/oauth2/token", listOf("grant_type" to "refresh_token", "refresh_token" to refresh))
                expect(again.statusCode() == 400 && errorOf(again) == " invalid_grant", "a revoked refresh token answered ${again.statusCode()}${errorOf(again)}")
                expect(bearer("/api/oauth2/userinfo", access).statusCode() == 401, "a revoked family's access token still works")
            }
        }

        /** A form POST with client_secret_basic, as a client's server sends it. */
        private fun oauth(path: String, form: List<Pair<String, String>>): HttpResponse<String> {
            val credentials = "${FormCodec.encode(CLIENT)}:${FormCodec.encode(oidc.clientSecret)}"
            return client.send(
                HttpRequest.newBuilder(URI("$base$path"))
                    .timeout(Duration.ofSeconds(30))
                    .header("Content-Type", "application/x-www-form-urlencoded")
                    .header("Authorization", "Basic " + Base64.getEncoder().encodeToString(credentials.toByteArray(Charsets.UTF_8)))
                    .POST(HttpRequest.BodyPublishers.ofString(FormCodec.encode(form)))
                    .build(),
                HttpResponse.BodyHandlers.ofString(),
            )
        }

        private fun bearer(path: String, token: String): HttpResponse<String> = client.send(
            HttpRequest.newBuilder(URI("$base$path")).timeout(Duration.ofSeconds(30)).header("Authorization", "Bearer $token").GET().build(),
            HttpResponse.BodyHandlers.ofString(),
        )

        /** An OAuth refusal's error code, after a space, or nothing; never a token. */
        private fun errorOf(reply: HttpResponse<String>): String =
            runCatching { (reply.json()["error"] as? JsonString)?.value }.getOrNull()?.let { " $it" } ?: ""

        private fun step(name: String, work: () -> Unit) {
            try {
                work()
                println("smoke: $name ok")
            } catch (error: Exception) {
                failed += 1
                println("smoke: $name failed: ${error.message}")
            }
        }

        private fun expect(condition: Boolean, what: String) {
            if (!condition) throw IllegalStateException(what)
        }

        private fun waitForHealth(): Boolean {
            val deadline = System.nanoTime() + Duration.ofSeconds(90).toNanos()
            while (System.nanoTime() < deadline && process.isAlive) {
                val ok = runCatching { get("/api/health").statusCode() == 200 }.getOrDefault(false)
                if (ok) return true
                Thread.sleep(250)
            }
            return false
        }

        /** One raw exchange, for requests the JDK client won't send; the answer read as ISO-8859-1. */
        private fun raw(request: String): String {
            val uri = URI(base)
            java.net.Socket(uri.host, uri.port).use { socket ->
                socket.soTimeout = 15_000
                socket.getOutputStream().write(request.toByteArray(Charsets.UTF_8))
                socket.shutdownOutput()
                return socket.getInputStream().readAllBytes().toString(Charsets.ISO_8859_1)
            }
        }

        private fun contactBody() = JsonWriter.write(obj("name" to "Smoke Run", "email" to "smoke@example.com", "message" to "A message from the smoke run."))

        private fun get(path: String): HttpResponse<String> =
            client.send(HttpRequest.newBuilder(URI("$base$path")).timeout(Duration.ofSeconds(30)).GET().build(), HttpResponse.BodyHandlers.ofString())

        private fun post(path: String, body: Map<String, Any?>): HttpResponse<String> {
            val reply = send(path, "application/json", JsonWriter.write(body), app)
            if (reply.statusCode() != 200) throw IllegalStateException("$path answered ${reply.statusCode()}")
            return reply
        }

        private fun send(path: String, type: String, body: String, origin: String): HttpResponse<String> = client.send(
            HttpRequest.newBuilder(URI("$base$path"))
                .timeout(Duration.ofSeconds(30))
                .header("Content-Type", type)
                .header("Origin", origin)
                .POST(HttpRequest.BodyPublishers.ofString(body))
                .build(),
            HttpResponse.BodyHandlers.ofString(),
        )

        private fun HttpResponse<String>.json(): JsonObject = StrictJson.parse(body()) as JsonObject
    }
}
