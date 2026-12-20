package com.gahyki.theweb.oidc

import com.gahyki.theweb.config.OidcSettings
import com.gahyki.theweb.crypto.SigningKey
import com.gahyki.theweb.http.FormCodec
import com.gahyki.theweb.json.JsonObject
import com.gahyki.theweb.json.JsonString
import com.gahyki.theweb.json.JsonWriter
import com.gahyki.theweb.json.StrictJson
import com.gahyki.theweb.json.obj
import com.gahyki.theweb.support.Answer
import com.gahyki.theweb.support.Fixtures
import com.gahyki.theweb.support.FreshIps
import com.gahyki.theweb.support.MutableClock
import com.gahyki.theweb.support.TestApp
import com.gahyki.theweb.support.TestDatabase
import com.gahyki.theweb.support.TestEnv
import com.gahyki.theweb.support.TestKeys
import java.math.BigInteger
import java.security.KeyFactory
import java.security.SecureRandom
import java.security.Signature
import java.security.interfaces.RSAPublicKey
import java.security.spec.RSAPublicKeySpec
import java.time.Duration
import java.time.Instant
import java.util.Base64

/**
 * A signed-in app with OpenID Connect on and two clients: `archive`, with two secrets (as during a
 * rotation), and `other`, whose redirect URI holds a query. Each request comes from a new
 * forwarded address unless it names one, so per-IP limits stay out of the way.
 */
class OidcHarness(val database: TestDatabase, vararg configs: Class<*>) : AutoCloseable {
    val app: TestApp = TestApp.start(TestEnv.signIn(database, mapOf("TRUST_PROXY_HOPS" to "1") + oidcEnv()), *configs)
    val clock: MutableClock = app.bean()
    val fixtures = Fixtures(database.jdbc)
    val client = app.client()
    val issuer = "${TestEnv.ORIGIN}/api/oauth2"
    private val ips = FreshIps("203.0")
    private val random = SecureRandom()
    private var people = 0

    override fun close() = app.close()

    fun nextIp(): String = ips.next()

    data class Person(val id: String, val email: String, val sessionId: String, val cookie: String, val password: String, val totpSecret: String)

    /** An account with a live, two-factor session made now. */
    fun signedIn(role: String? = "premium", email: String = "person-${++people}@example.com", lifetime: Duration = Duration.ofDays(1), twoFactorVerified: Boolean = true): Person {
        val person = fixtures.person(email, role)
        val token = fixtures.session(person.id, twoFactorVerified, clock.instant(), lifetime)
        val sessionId = database.jdbc.sql("""select "id" from "session" where "token" = ?""").param(token).query(String::class.java).single()
        return Person(person.id, email, sessionId, fixtures.sessionCookie(token), person.password, person.totpSecret)
    }

    class Pkce(val verifier: String) {
        val challenge: String = TokenRoutes.s256(verifier)
    }

    fun pkce(): Pkce = Pkce(SigningKey.base64Url(ByteArray(32).also(random::nextBytes)))

    /** A valid authorize request for `clientId`, in the order a client might send it. */
    fun params(clientId: String = ARCHIVE, pkce: Pkce = pkce(), scope: String = "openid email", state: String = "state-${random.nextInt(1_000_000)}", nonce: String = "nonce-1"): List<Pair<String, String>> =
        listOf(
            "response_type" to "code",
            "client_id" to clientId,
            "redirect_uri" to redirectOf(clientId),
            "scope" to scope,
            "state" to state,
            "nonce" to nonce,
            "code_challenge" to pkce.challenge,
            "code_challenge_method" to "S256",
        )

    fun authorize(params: List<Pair<String, String>>, cookie: String? = null, ip: String = nextIp(), method: String = "GET"): Answer =
        authorizeQuery(FormCodec.encode(params), cookie, ip, method)

    fun authorizeQuery(query: String, cookie: String? = null, ip: String = nextIp(), method: String = "GET"): Answer {
        val headers = linkedMapOf("X-Forwarded-For" to ip, "User-Agent" to USER_AGENT)
        if (cookie != null) headers["Cookie"] = cookie
        return client.send(method, "/api/oauth2/authorize?$query", null, headers)
    }

    /** The query exactly as given, even one the JDK client won't send. */
    fun authorizeRaw(query: String, cookie: String?): Answer = app.raw().request(
        "GET",
        "/api/oauth2/authorize?$query",
        listOfNotNull("Host: 127.0.0.1", "X-Forwarded-For: ${nextIp()}", cookie?.let { "Cookie: $it" }),
    )

    /** The query the answer's Location adds to the client's redirect URI. */
    fun redirected(answer: Answer, clientId: String = ARCHIVE): Map<String, String> {
        val location = answer.header("location") ?: error("No Location: $answer")
        val redirect = redirectOf(clientId)
        check(location.startsWith(redirect)) { "Not the client's redirect: $location" }
        val query = location.removePrefix(redirect).removePrefix("?").removePrefix("&")
        val fields = (FormCodec.decode(query) as FormCodec.Result.Ok).fields
        return fields
    }

    data class Started(val code: String, val pkce: Pkce, val params: List<Pair<String, String>>)

    /** A code for `who`, through authorize. */
    fun code(who: Person, clientId: String = ARCHIVE, scope: String = "openid email"): Started {
        val pkce = pkce()
        val params = params(clientId, pkce, scope)
        val answer = authorize(params, who.cookie)
        check(answer.status == 302) { answer.toString() }
        val code = redirected(answer, clientId)["code"] ?: error("No code: ${answer.header("location")}")
        return Started(code, pkce, params)
    }

    fun basic(id: String, secret: String = TestKeys.secret(id)): String =
        "Basic " + Base64.getEncoder().encodeToString("${FormCodec.encode(id)}:${FormCodec.encode(secret)}".toByteArray(Charsets.UTF_8))

    fun post(path: String, form: List<Pair<String, String>>, authorization: String?, ip: String = nextIp(), extra: Map<String, String> = emptyMap()): Answer {
        val headers = linkedMapOf("Content-Type" to "application/x-www-form-urlencoded", "X-Forwarded-For" to ip, "User-Agent" to USER_AGENT)
        if (authorization != null) headers["Authorization"] = authorization
        headers.putAll(extra)
        return client.send("POST", path, FormCodec.encode(form).toByteArray(Charsets.US_ASCII), headers)
    }

    fun token(form: List<Pair<String, String>>, clientId: String = ARCHIVE, authorization: String? = basic(clientId), ip: String = nextIp()): Answer =
        post("/api/oauth2/token", form, authorization, ip)

    fun exchange(started: Started, clientId: String = ARCHIVE, redirectUri: String = redirectOf(clientId), verifier: String = started.pkce.verifier): Answer =
        token(listOf("grant_type" to "authorization_code", "code" to started.code, "redirect_uri" to redirectUri, "code_verifier" to verifier), clientId)

    fun refresh(refreshToken: String, clientId: String = ARCHIVE, scope: String? = null, ip: String = nextIp()): Answer =
        token(listOf("grant_type" to "refresh_token", "refresh_token" to refreshToken) + listOfNotNull(scope?.let { "scope" to it }), clientId, ip = ip)

    fun userinfo(accessToken: String?, ip: String = nextIp(), authorization: String? = accessToken?.let { "Bearer $it" }): Answer {
        val headers = linkedMapOf("X-Forwarded-For" to ip)
        if (authorization != null) headers["Authorization"] = authorization
        return client.get("/api/oauth2/userinfo", headers)
    }

    fun revoke(token: String, clientId: String = ARCHIVE): Answer = post("/api/oauth2/revoke", listOf("token" to token, "token_type_hint" to "refresh_token"), basic(clientId))

    class Tokens(val access: String, val refresh: String, val idToken: String?, val body: JsonObject)

    fun tokensOf(answer: Answer): Tokens {
        check(answer.status == 200) { answer.toString() }
        val body = answer.json() as JsonObject
        fun text(key: String) = (body[key] as? JsonString)?.value
        return Tokens(text("access_token")!!, text("refresh_token")!!, text("id_token"), body)
    }

    /** authorize, then the code exchange. */
    fun issue(who: Person, clientId: String = ARCHIVE, scope: String = "openid email"): Tokens = tokensOf(exchange(code(who, clientId, scope), clientId))

    fun later(by: Duration) = clock.advance(by)

    val now: Instant get() = clock.instant()

    fun count(sql: String, vararg params: Any): Int = database.jdbc.sql(sql).params(*params).query(Int::class.java).single()

    companion object {
        const val ARCHIVE = "archive"
        const val OTHER = "other"
        const val RP = "https://rp.example"
        const val USER_AGENT = "OidcHarness/1"

        /** archive's second secret, the one a rotation adds. */
        val ARCHIVE_NEXT_SECRET: String = TestKeys.secret("archive next")

        fun redirectOf(clientId: String): String = if (clientId == OTHER) "$RP/$OTHER/callback?app=other" else "$RP/$clientId/callback"

        fun oidcEnv(): Map<String, String> = mapOf(
            "OIDC_SIGNING_KEY" to TestKeys.signing.pem(),
            "OIDC_CLIENTS" to JsonWriter.write(
                listOf(
                    obj(
                        "id" to ARCHIVE,
                        "redirectUris" to listOf(redirectOf(ARCHIVE)),
                        "secretSha256" to listOf(OidcSettings.secretHash(TestKeys.secret(ARCHIVE)), OidcSettings.secretHash(ARCHIVE_NEXT_SECRET)),
                    ),
                    obj("id" to OTHER, "redirectUris" to listOf(redirectOf(OTHER)), "secretSha256" to listOf(OidcSettings.secretHash(TestKeys.secret(OTHER)))),
                ),
            ),
        )

        /** The JWKS's one key as a JDK public key. */
        fun publicKey(jwks: Answer): RSAPublicKey {
            val key = ((jwks.json() as JsonObject)["keys"] as com.gahyki.theweb.json.JsonArray).items.single() as JsonObject
            fun part(name: String) = BigInteger(1, Base64.getUrlDecoder().decode((key[name] as JsonString).value))
            return KeyFactory.getInstance("RSA").generatePublic(RSAPublicKeySpec(part("n"), part("e"))) as RSAPublicKey
        }

        class Jwt(val header: String, val payload: String, val signatureValid: Boolean) {
            val claims: JsonObject get() = StrictJson.parse(payload) as JsonObject
        }

        /** A compact JWS checked with SHA256withRSA against `key`. */
        fun readJwt(jwt: String, key: RSAPublicKey): Jwt {
            val parts = jwt.split('.')
            check(parts.size == 3)
            val decoder = Base64.getUrlDecoder()
            val valid = Signature.getInstance("SHA256withRSA").run {
                initVerify(key)
                update("${parts[0]}.${parts[1]}".toByteArray(Charsets.US_ASCII))
                verify(decoder.decode(parts[2]))
            }
            return Jwt(decoder.decode(parts[0]).toString(Charsets.UTF_8), decoder.decode(parts[1]).toString(Charsets.UTF_8), valid)
        }
    }
}
