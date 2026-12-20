package com.gahyki.theweb.http

import com.gahyki.theweb.support.Answer
import com.gahyki.theweb.support.LogCapture
import com.gahyki.theweb.support.MutableClock
import com.gahyki.theweb.support.TestApp
import com.gahyki.theweb.support.TestEnv
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestInstance
import java.time.Duration

@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class PipelineTest {
    /** Sign-in on, with a database URL nothing connects to: these requests must never reach it. */
    private val env = mapOf(
        "BETTER_AUTH_URL" to TestEnv.ORIGIN,
        "BETTER_AUTH_SECRET" to TestEnv.SECRET,
        "DATABASE_URL" to "postgres://nobody:nothing@127.0.0.1:9/none",
        "AUTH_OWNER_EMAIL" to TestEnv.OWNER_EMAIL,
        "APP_ORIGIN" to "http://site.example",
        "ALLOWED_HOSTS" to "127.0.0.1",
    )
    private val app = TestApp.start(env, StubRoutes::class.java)
    private val off = TestApp.start(emptyMap(), StubRoutes::class.java)
    private val log = app.bean<StubLog>()
    private val client = app.client().also { it.defaults["Origin"] = TestEnv.ORIGIN }

    @AfterAll
    fun stop() {
        app.close()
        off.close()
    }

    @BeforeEach
    fun reset() {
        log.refusals.clear()
        log.calls.clear()
        app.database.reset()
    }

    private fun assertPolicy(answer: Answer, label: String) {
        for ((name, value) in SECTION_5_1.drop(1)) {
            assertThat(answer.header(name)).`as`("$label $name").isEqualTo(value)
        }
        assertThat(answer.header("x-powered-by")).isNull()
        assertThat(answer.header("server")).isNull()
        assertThat(answer.all("content-security-policy")).`as`(label).hasSize(1)
    }

    private fun assertApi404(answer: Answer, label: String) {
        assertThat(answer.status).`as`(label).isEqualTo(404)
        assertThat(answer.text).`as`(label).isEqualTo("""{"error":"Not found."}""")
        assertThat(answer.header("cache-control")).`as`(label).isEqualTo("no-store")
        assertApiHeaders(answer, label)
    }

    private fun assertGate404(answer: Answer, label: String) {
        assertThat(answer.status).`as`(label).isEqualTo(404)
        assertThat(answer.text).`as`(label).isEqualTo("Not found.")
        assertGateHeaders(answer, label)
    }

    private fun assertGateHeaders(answer: Answer, label: String) {
        assertThat(answer.header("content-security-policy")).`as`(label).isEqualTo(com.gahyki.theweb.contract.AppContract.current.sandboxCsp)
        assertThat(answer.header("x-robots-tag")).`as`(label).isEqualTo("noindex")
        assertThat(answer.header("cache-control")).`as`(label).isEqualTo("no-store")
        assertPolicy(answer, label)
    }

    private fun assertApiHeaders(answer: Answer, label: String) {
        assertThat(answer.header("content-security-policy")).`as`(label).isEqualTo(SECTION_5_1[0].second)
        assertThat(answer.header("x-robots-tag")).`as`(label).isNull()
        assertPolicy(answer, label)
    }

    /** The bytes of one request, with header values given as UTF-8, as a browser or curl sends them. */
    private fun utf8Request(method: String, path: String, vararg headers: String): ByteArray =
        ("$method $path HTTP/1.1\r\nHost: 127.0.0.1\r\n" + headers.joinToString("") { "$it\r\n" } + "Connection: close\r\n\r\n").toByteArray(Charsets.UTF_8)

    @Test
    fun `the 5_1 headers are sent as written there, in that order, on api and gate answers`() {
        val api = app.raw().request("GET", "/api/stub/get")
        assertThat(api.headers.entries.filter { it.key in SECTION_5_1.map { (name, _) -> name } }.map { it.key to it.value.single() })
            .containsExactlyElementsOf(SECTION_5_1)
        val gate = app.raw().request("GET", "/nope")
        val gateHeaders = listOf("content-security-policy" to com.gahyki.theweb.contract.AppContract.current.sandboxCsp) + SECTION_5_1.drop(1)
        assertThat(gate.headers.entries.filter { it.key in SECTION_5_1.map { (name, _) -> name } }.map { it.key to it.value.single() })
            .containsExactlyElementsOf(gateHeaders)
    }

    @Test
    fun `every answer carries the header policy, and api answers no-store unless the route sets its own`() {
        val get = client.get("/api/stub/get")
        assertThat(get.status).isEqualTo(200)
        assertPolicy(get, "get")
        assertThat(get.header("cache-control")).isEqualTo("private, max-age=60")
        assertPolicy(client.get("/api/nope"), "404")
        assertPolicy(client.get("/nope"), "gate")
    }

    @Test
    fun `H23 API paths are exact, case-sensitive and without a trailing slash`() {
        for (path in listOf("/API/HEALTH", "/api/health/", "/api/Health", "/api/%68ealth", "/api", "/api/", "/Api/x", "/api/health/x")) {
            assertApi404(app.raw().request("GET", path), path)
        }
        assertApi404(client.post("/api/health", emptyMap<String, Any>()), "POST health")
        assertThat(app.raw().request("HEAD", "/api/health").status).isEqualTo(200)
        assertGate404(client.get("/apiary"), "/apiary")
    }

    @Test
    fun `H22 the firewall refuses methods and paths with the right 404`() {
        for (method in listOf("DELETE", "PUT", "PATCH", "OPTIONS", "TRACE")) {
            assertApi404(app.raw().request(method, "/api/health"), "$method /api/health")
            assertGate404(app.raw().request(method, "/sandbox"), "$method /sandbox")
        }
        for (path in listOf("/api//health", "/api/%2Fhealth", "/api/health;x", "/api/./health", "/api/%2e/health")) {
            assertApi404(app.raw().request("GET", path), path)
        }
        for (path in listOf("/sandbox-assets//index-a1.js", "/a/%2e%2e/b", "/sandbox;x", "//sandbox", "/x%25y")) {
            assertGate404(app.raw().request("GET", path), path)
        }
    }

    @Test
    fun `unknown auth paths are 404 with no database call, signed in or not`() {
        for (path in listOf(
            "/sign-up/email", "/two-factor/enable", "/two-factor/disable", "/two-factor/get-totp-uri", "/two-factor/generate-backup-codes",
            "/two-factor/view-backup-codes", "/reset-password", "/request-password-reset", "/change-password", "/change-email",
            "/update-user", "/delete-user", "/revoke-sessions", "/update-session", "/list-sessions", "/register", "/register/",
            "/register/check/", "/register/other", "/REGISTER/check", "/no-such-endpoint", "/GET-SESSION", "/sign-in/email/",
            "/account", "/account/", "/account/name/", "/account/delete/", "/ACCOUNT/delete", "/account/other", "/account/rename",
        )) {
            val answer = client.post("/api/auth$path", mapOf("password" to "x"), mapOf("Cookie" to "better-auth.session_token=x"))
            assertApi404(answer, path)
            assertApi404(off.client().post("/api/auth$path", mapOf("password" to "x")), "off $path")
        }
        assertApi404(app.raw().request("POST", "/API/AUTH/sign-in/email"), "upper")
        assertThat(app.database.connections).isZero()
    }

    @Test
    fun `a route that needs sign-in answers 503 while it is off`() {
        val answer = off.client().post("/api/stub/sign-in", mapOf("code" to "123456"), mapOf("Origin" to TestEnv.ORIGIN))
        assertThat(answer.status).isEqualTo(503)
        assertThat(answer.text).isEqualTo("""{"error":"Sign-in is not configured."}""")
        assertThat(off.client().get("/api/stub/signed-in").status).isEqualTo(503)
        assertThat(off.client().post("/api/stub/sign-in", null).status).isEqualTo(503)
    }

    @Test
    fun `H2 bodies with duplicate keys, bad UTF-8, a BOM, trailing data or deep nesting are bad JSON`() {
        val bodies = listOf(
            """{"code":"123456","code":"654321"}""".toByteArray(),
            byteArrayOf('{'.code.toByte(), '"'.code.toByte(), 0xC3.toByte(), 0x28, '"'.code.toByte(), ':'.code.toByte(), '1'.code.toByte(), '}'.code.toByte()),
            byteArrayOf(0xEF.toByte(), 0xBB.toByte(), 0xBF.toByte()) + """{"code":"123456"}""".toByteArray(),
            """{"code":"123456"} x""".toByteArray(),
            """{"code":"123456"}{}""".toByteArray(),
            ("""{"code":"123456","note":""" + "[".repeat(9) + "]".repeat(9) + "}").toByteArray(),
            "\"123456\"".toByteArray(),
            byteArrayOf(0xED.toByte(), 0xA0.toByte(), 0x80.toByte()),
        )
        for (body in bodies) {
            val answer = client.send("POST", "/api/stub/sign-in", body, mapOf("Content-Type" to "application/json"))
            assertThat(answer.status).`as`(String(body)).isEqualTo(400)
            assertThat(answer.text).isEqualTo("""{"error":"Request body must be valid JSON."}""")
            assertThat(answer.header("content-type")).startsWith("application/json").contains("charset=utf-8")
        }
        assertThat(log.calls).isEmpty()
        assertThat(log.refusals).isEmpty()
    }

    @Test
    fun `H3 only identity encoding and utf-8, and at most 10240 bytes`() {
        fun post(body: ByteArray, type: String, extra: Map<String, String> = emptyMap()) =
            client.send("POST", "/api/stub/site", body, mapOf("Content-Type" to type, "Origin" to "http://site.example") + extra)
        val json = """{"a":1}""".toByteArray()
        assertThat(post(json, "application/json").status).isEqualTo(202)
        assertThat(post(json, "APPLICATION/JSON; Charset=UTF-8").status).isEqualTo(202)
        for ((type, message) in listOf(
            "application/json; charset=latin1" to "The request could not be read.",
            "text/plain" to "Content-Type must be application/json.",
            "application/vnd.api+json" to "Content-Type must be application/json.",
            "application/json; foo=bar" to "Content-Type must be application/json.",
        )) {
            val answer = post(json, type)
            assertThat(answer.status).`as`(type).isEqualTo(415)
            assertThat(answer.text).`as`(type).isEqualTo("""{"error":"$message"}""")
        }
        val gzip = post(java.io.ByteArrayOutputStream().also { out -> java.util.zip.GZIPOutputStream(out).use { it.write(json) } }.toByteArray(), "application/json", mapOf("Content-Encoding" to "gzip"))
        assertThat(gzip.status).isEqualTo(415)
        assertThat(gzip.text).isEqualTo("""{"error":"The request could not be read."}""")
        val padded = { size: Int -> ("""{"a":"""" + "x".repeat(size - 8) + """"}""").toByteArray() }
        assertThat(post(padded(10240), "application/json").status).isEqualTo(202)
        val big = post(padded(10241), "application/json")
        assertThat(big.status).isEqualTo(413)
        assertThat(big.text).isEqualTo("""{"error":"Request body is too large."}""")
        // A Content-Length over the cap is refused before a byte is read.
        val declared = app.raw().request(
            "POST", "/api/stub/site",
            listOf("Host: 127.0.0.1", "Origin: http://site.example", "Content-Type: application/json", "Content-Length: 20000"),
            "{}".toByteArray(),
        )
        assertThat(declared.status).isEqualTo(413)
        val chunked = app.raw().request(
            "POST", "/api/stub/site",
            listOf("Host: 127.0.0.1", "Origin: http://site.example", "Content-Type: application/json", "Transfer-Encoding: chunked"),
            chunk(padded(10241)),
        )
        assertThat(chunked.status).isEqualTo(413)
        assertThat(client.post("/api/stub/sign-in", mapOf("code" to "123456"), mapOf("User-Agent" to "u".repeat(8000))).status).isEqualTo(200)
    }

    @Test
    fun `no body counts as an empty object, except where Content-Type is always required`() {
        assertThat(app.raw().request("POST", "/api/stub/empty", listOf("Host: 127.0.0.1", "Origin: ${TestEnv.ORIGIN}")).status).isEqualTo(200)
        // A Content-Length of 0 still says there is a body, as type-is reads it, so it needs its type.
        assertThat(client.post("/api/stub/empty", null).status).isEqualTo(415)
        assertThat(client.send("POST", "/api/stub/empty", ByteArray(0), mapOf("Content-Type" to "application/json")).status).isEqualTo(200)
        val site = client.post("/api/stub/site", null, mapOf("Origin" to "http://site.example"))
        assertThat(site.status).isEqualTo(415)
        assertThat(site.text).isEqualTo("""{"error":"Content-Type must be application/json."}""")
    }

    @Test
    fun `a GET with a body is refused before the handler, a chunked empty one too`() {
        for ((headers, body) in listOf(
            listOf("Host: 127.0.0.1", "Content-Type: application/json") to "{}".toByteArray(),
            listOf("Host: 127.0.0.1", "Content-Type: text/plain") to "hi".toByteArray(),
            listOf("Host: 127.0.0.1", "Transfer-Encoding: chunked") to "0\r\n\r\n".toByteArray(),
        )) {
            val get = app.raw().request("GET", "/api/stub/get", headers, body)
            assertThat(get.status).`as`(headers.toString()).isEqualTo(400)
            assertThat(get.text).`as`(headers.toString()).isEqualTo("""{"error":"The request could not be read."}""")
        }
        assertThat(app.raw().request("GET", "/api/stub/get", listOf("Host: 127.0.0.1", "Content-Length: 0")).status).isEqualTo(200)
    }

    @Test
    fun `gate paths take GET and HEAD with no body`() {
        assertGate404(client.post("/sandbox", emptyMap<String, Any>()), "POST")
        val body = app.raw().request("GET", "/sandbox", listOf("Host: 127.0.0.1", "Content-Type: application/json"), "{".toByteArray())
        assertThat(body.status).isEqualTo(400)
        assertThat(body.text).isEqualTo("Bad request.")
        assertThat(body.header("x-robots-tag")).isEqualTo("noindex")
        assertGate404(app.raw().request("GET", "/x"), "no gate")
    }

    @Test
    fun `H5 every sign-in POST needs the exact Origin and an allowed Host`() {
        val body = """{"code":"123456"}""".toByteArray()
        fun raw(headers: List<String>) = app.raw().request("POST", "/api/stub/sign-in", listOf("Content-Type: application/json") + headers, body)
        val cases = listOf(
            listOf("Host: 127.0.0.1") to "MISSING_OR_NULL_ORIGIN",
            listOf("Host: 127.0.0.1", "Origin: null") to "MISSING_OR_NULL_ORIGIN",
            listOf("Host: 127.0.0.1", "Referer: ${TestEnv.ORIGIN}/sign-in") to "MISSING_OR_NULL_ORIGIN",
            listOf("Host: 127.0.0.1", "Origin: https://evil.example") to "INVALID_ORIGIN",
            listOf("Host: 127.0.0.1", "Origin: ${TestEnv.ORIGIN}/") to "INVALID_ORIGIN",
            listOf("Host: 127.0.0.1", "Origin: http://site.example") to "INVALID_ORIGIN",
            listOf("Host: evil.example", "Origin: ${TestEnv.ORIGIN}") to "INVALID_ORIGIN",
            listOf("Host: 127.0.0.1", "Sec-Fetch-Site: cross-site", "Sec-Fetch-Mode: navigate") to "CROSS_SITE_NAVIGATION_LOGIN_BLOCKED",
        )
        for ((headers, code) in cases) {
            val answer = raw(headers)
            assertThat(answer.status).`as`(headers.toString()).isEqualTo(403)
            assertThat(answer.json().toString()).`as`(headers.toString()).contains(code)
            assertThat(answer.header("content-type")).isEqualTo("application/json")
        }
        assertThat(raw(listOf("Host: 127.0.0.1:${app.port}", "Origin: ${TestEnv.ORIGIN}")).status).isEqualTo(200)
        assertThat(log.calls).hasSize(1)
        assertThat(log.refusals.map { it.code }).containsExactlyElementsOf(cases.map { it.second })
        assertThat(log.refusals.map { it.status }.toSet()).containsExactly(403)
        assertThat(app.database.connections).isZero()
    }

    @Test
    fun `H5 H15 the account routes need the exact Origin, then a validly signed session cookie, before the session is read`() {
        val cookie = "Cookie: better-auth.session_token=${"A".repeat(32)}"
        fun raw(path: String, body: String, headers: List<String>) =
            app.raw().request("POST", path, listOf("Content-Type: application/json", cookie) + headers, body.toByteArray())
        val name = "/api/auth/account/name"
        val names = """{"firstName":"Ada","lastName":"Lovelace"}"""
        // The delete's guard refusals go to the sign-in log, as sign-in's do, so AccountRoutesTest has them.
        for ((headers, code) in listOf(
            listOf("Host: 127.0.0.1") to "MISSING_OR_NULL_ORIGIN",
            listOf("Host: 127.0.0.1", "Origin: https://evil.example") to "INVALID_ORIGIN",
            listOf("Host: 127.0.0.1", "Origin: http://site.example") to "INVALID_ORIGIN",
            listOf("Host: evil.example", "Origin: ${TestEnv.ORIGIN}") to "INVALID_ORIGIN",
            listOf("Host: 127.0.0.1", "Sec-Fetch-Site: cross-site", "Sec-Fetch-Mode: navigate") to "CROSS_SITE_NAVIGATION_LOGIN_BLOCKED",
        )) {
            val answer = raw(name, names, headers)
            assertThat(answer.status).`as`(headers.toString()).isEqualTo(403)
            assertThat(answer.json().toString()).`as`(headers.toString()).contains(code)
        }
        // An unsigned cookie with the right Origin is signed out, as the account check answers it, and nothing is logged.
        for ((path, body) in listOf(name to names, "/api/auth/account/delete" to """{"confirm":"delete"}""")) {
            val signedOut = raw(path, body, listOf("Host: 127.0.0.1", "Origin: ${TestEnv.ORIGIN}"))
            assertThat(signedOut.status to signedOut.text).`as`(path).isEqualTo(401 to """{"error":"Sign in to continue.","code":"signed_out"}""")
        }
        assertThat(app.database.connections).isZero()
    }

    @Test
    fun `H5 the contact-style guard needs an Origin in APP_ORIGIN and an allowed Host`() {
        fun raw(headers: List<String>) = app.raw().request("POST", "/api/stub/site", listOf("Content-Type: application/json") + headers, "{}".toByteArray())
        for (headers in listOf(listOf("Host: 127.0.0.1"), listOf("Host: 127.0.0.1", "Origin: ${TestEnv.ORIGIN}"), listOf("Host: evil.example", "Origin: http://site.example"))) {
            val answer = raw(headers)
            assertThat(answer.status).`as`(headers.toString()).isEqualTo(403)
            assertThat(answer.text).isEqualTo("""{"error":"Request origin is not allowed."}""")
        }
        assertThat(raw(listOf("Host: 127.0.0.1", "Origin: http://site.example")).status).isEqualTo(202)
    }

    @Test
    fun `H4 Content-Type and body come before Host and Origin, and only guard and schema refusals are reported`() {
        val wrongType = client.post("/api/stub/sign-in", "{}", mapOf("Origin" to "https://evil.example", "Content-Type" to "text/plain"))
        assertThat(wrongType.status).isEqualTo(415)
        val badJson = client.post("/api/stub/sign-in", "{", mapOf("Origin" to "https://evil.example"))
        assertThat(badJson.status).isEqualTo(400)
        assertThat(log.refusals).isEmpty()
        val invalid = client.post("/api/stub/sign-in", mapOf("code" to 123456, "rememberMe" to false))
        assertThat(invalid.status).isEqualTo(400)
        assertThat(invalid.text).isEqualTo(
            """{"message":"[body.code] Invalid input: expected string, received number; [body] Unrecognized key","code":"VALIDATION_ERROR"}""",
        )
        assertThat(log.refusals.single().code).isEqualTo("VALIDATION_ERROR")
        assertThat(log.refusals.single().status).isEqualTo(400)
        assertThat(log.refusals.single().body.toString()).contains("rememberMe")
        assertThat(log.calls).isEmpty()
    }

    private fun form(body: ByteArray, headers: List<String> = listOf("Content-Type: application/x-www-form-urlencoded")) =
        app.raw().request("POST", "/api/stub/form", listOf("Host: 127.0.0.1") + headers, body)

    private fun assertOAuthError(answer: Answer, status: Int, description: String, label: String) {
        assertThat(answer.status).`as`(label).isEqualTo(status)
        assertThat(answer.text).`as`(label).isEqualTo("""{"error":"invalid_request","error_description":"$description"}""")
        assertThat(answer.header("content-type")).`as`(label).startsWith("application/json").contains("charset=utf-8")
        assertThat(answer.header("cache-control")).`as`(label).isEqualTo("no-store")
    }

    @Test
    fun `form bodies take the form type, at most charset utf-8, and give the handler every parameter, unknown ones too`() {
        val ok = form("grant_type=refresh_token&refresh_token=a%2Bb&extra=x+y".toByteArray())
        assertThat(ok.status).isEqualTo(200)
        assertThat(ok.text).isEqualTo("""{"grant_type":"refresh_token","refresh_token":"a+b","extra":"x y"}""")
        assertThat(form("a=1".toByteArray(), listOf("Content-Type: Application/X-WWW-Form-Urlencoded; Charset=\"UTF-8\"")).status).isEqualTo(200)
        val empty = form(ByteArray(0), listOf("Content-Type: application/x-www-form-urlencoded", "Content-Length: 0"))
        assertThat(listOf(empty.status, empty.text)).containsExactly(200, "{}")
        val type = "Content-Type must be application/x-www-form-urlencoded."
        for ((headers, description) in listOf(
            emptyList<String>() to type,
            listOf("Content-Type: application/json") to type,
            listOf("Content-Type: multipart/form-data; boundary=x") to type,
            listOf("Content-Type: application/x-www-form-urlencoded; foo=bar") to type,
            listOf("Content-Type: application/x-www-form-urlencoded; charset=latin1") to "The request could not be read.",
            listOf("Content-Type: application/x-www-form-urlencoded", "Content-Encoding: gzip") to "The request could not be read.",
        )) {
            assertOAuthError(form("a=1".toByteArray(), headers), 415, description, headers.toString())
        }
        assertOAuthError(app.raw().request("POST", "/api/stub/form", listOf("Host: 127.0.0.1")), 415, type, "no body, no type")
        assertThat(log.calls).hasSize(3)
        assertThat(log.refusals).isEmpty()
    }

    @Test
    fun `H3 form bodies are capped at 10240 bytes and must be strict UTF-8 with good escapes and no parameter twice`() {
        val padded = { size: Int -> ("a=" + "x".repeat(size - 2)).toByteArray() }
        assertThat(form(padded(10240)).status).isEqualTo(200)
        assertOAuthError(form(padded(10241)), 413, "Request body is too large.", "10241 bytes")
        val declared = form("a=1".toByteArray(), listOf("Content-Type: application/x-www-form-urlencoded", "Content-Length: 20000"))
        assertOAuthError(declared, 413, "Request body is too large.", "declared")
        val chunked = form(chunk(padded(10241)), listOf("Content-Type: application/x-www-form-urlencoded", "Transfer-Encoding: chunked"))
        assertOAuthError(chunked, 413, "Request body is too large.", "chunked")
        for (body in listOf(byteArrayOf('a'.code.toByte(), '='.code.toByte(), 0xC3.toByte(), 0x28), "a=%C3".toByteArray(), "a=%zz".toByteArray(), "a=b c".toByteArray())) {
            assertOAuthError(form(body), 400, FormCodec.MALFORMED, String(body, Charsets.ISO_8859_1))
        }
        assertOAuthError(form("code=a&code=b".toByteArray()), 400, FormCodec.REPEATED, "repeated")
        assertThat(log.refusals).isEmpty()
    }

    @Test
    fun `HOST_ONLY needs an allowed Host, whatever the Origin, and refuses in OAuth's shape after the body`() {
        val body = "a=1".toByteArray()
        fun raw(headers: List<String>) = app.raw().request("POST", "/api/stub/form", listOf("Content-Type: application/x-www-form-urlencoded") + headers, body)
        assertThat(raw(listOf("Host: 127.0.0.1")).status).isEqualTo(200)
        assertThat(raw(listOf("Host: 127.0.0.1:${app.port}", "Origin: https://evil.example", "Sec-Fetch-Site: cross-site", "Sec-Fetch-Mode: navigate")).status).isEqualTo(200)
        for (host in listOf("evil.example", "127.0.0.1.evil.example", "[::1]")) {
            assertOAuthError(raw(listOf("Host: $host")), 400, "Request host is not allowed.", host)
        }
        assertThat(log.refusals.map { it.status to it.code }).containsOnly(400 to "invalid_request").hasSize(3)
        // The body is read first, so a bad body and a bad Host give the body's answer, and nothing is reported.
        log.refusals.clear()
        val both = app.raw().request("POST", "/api/stub/form", listOf("Host: evil.example", "Content-Type: text/plain"), body)
        assertThat(both.status).isEqualTo(415)
        assertThat(log.refusals).isEmpty()
        assertThat(app.database.connections).isZero()
    }

    @Test
    fun `a route that is off answers exactly as an absent one, before its body or guard`() {
        val absent = app.raw().request("GET", "/api/stub/none")
        fun same(answer: Answer, label: String) {
            assertApi404(answer, label)
            assertThat(answer.header("content-type")).`as`(label).isEqualTo(absent.header("content-type"))
            assertThat(answer.header("content-length")).`as`(label).isEqualTo(absent.header("content-length"))
        }
        log.offRoutesOn = false
        try {
            same(app.raw().request("GET", "/api/stub/off"), "GET")
            val head = app.raw().request("HEAD", "/api/stub/off")
            assertThat(listOf(head.status, head.header("content-length"))).containsExactly(404, absent.header("content-length"))
            same(app.raw().request("GET", "/api/stub/off", listOf("Host: 127.0.0.1", "Content-Type: text/plain"), "x".toByteArray()), "GET with a body")
            same(app.raw().request("POST", "/api/stub/off", listOf("Host: evil.example", "Content-Type: text/plain"), "x".toByteArray()), "POST")
            assertThat(log.refusals).isEmpty()
            log.offRoutesOn = true
            assertThat(app.raw().request("GET", "/api/stub/off").status).isEqualTo(200)
            assertThat(app.raw().request("POST", "/api/stub/off", listOf("Host: 127.0.0.1", "Content-Type: application/x-www-form-urlencoded"), ByteArray(0)).status).isEqualTo(200)
        } finally {
            log.offRoutesOn = false
        }
    }

    @Test
    fun `form bodies and HOST_ONLY are for POST routes only`() {
        org.assertj.core.api.Assertions.assertThatThrownBy {
            RouteSpec("GET", "/api/x", ErrorFamily.API, BodyKind.Form, false, Guard.NONE) { Reply.NOT_FOUND_API }
        }.hasMessage("GET routes take no body.")
        org.assertj.core.api.Assertions.assertThatThrownBy {
            RouteSpec("GET", "/api/x", ErrorFamily.API, BodyKind.None, false, Guard.HOST_ONLY) { Reply.NOT_FOUND_API }
        }.hasMessage("Only POST routes have a guard.")
    }

    @Test
    fun `a refused Host is logged at most once a minute, cut and cleaned`() {
        LogCapture().use { logs ->
            val clock = app.bean<MutableClock>()
            clock.advance(Duration.ofMinutes(5))
            val host = "evil" + "x".repeat(100) + ".example"
            repeat(3) { app.raw().request("POST", "/api/stub/site", listOf("Host: $host", "Origin: http://site.example", "Content-Type: application/json"), "{}".toByteArray()) }
            val lines = logs.lines.filter { it.startsWith("Host not allowed: ") }
            assertThat(lines).containsExactly("Host not allowed: evil" + "x".repeat(60))
            assertThat(OriginGuard.shown("evil\u0001\u00e9x")).isEqualTo("evil??x")
            clock.advance(Duration.ofSeconds(61))
            app.raw().request("POST", "/api/stub/site", listOf("Host: other.example", "Origin: http://site.example", "Content-Type: application/json"), "{}".toByteArray())
            assertThat(logs.lines.filter { it.startsWith("Host not allowed: ") }).hasSize(2)
        }
    }

    @Test
    fun `an unexpected error is 500 in the route's family, and its log line is the first line only`() {
        LogCapture().use { logs ->
            val api = client.get("/api/stub/fails")
            assertThat(api.status).isEqualTo(500)
            assertThat(api.text).isEqualTo("""{"error":"Internal server error."}""")
            val auth = client.post("/api/stub/auth-fails", emptyMap<String, Any>())
            assertThat(auth.status).isEqualTo(500)
            assertThat(auth.body).isEmpty()
            assertThat(logs.lines).contains("Unhandled API error. Detail: Failing row contains (secret)", "Unhandled API error. boom")
            assertThat(logs.lines.joinToString()).doesNotContain("second line")
        }
    }

    @Test
    fun `Tomcat's own refusals have no body and carry the header policy of the path`() {
        val long = "h".repeat(17 * 1024)
        for ((label, status, request) in listOf(
            Triple("request line", 400, "GET /api/he alth HTTP/1.1\r\nHost: 127.0.0.1\r\n"),
            Triple("null byte", 400, "GET /api/health%00 HTTP/1.1\r\nHost: 127.0.0.1\r\n"),
            Triple("header block", 431, "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Long: $long\r\n"),
            Triple("header lines", 431, "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\n" + "X:\r\n".repeat(1000)),
            Triple("unknown transfer coding", 400, "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: gzip\r\n"),
            Triple("chunked after another coding", 400, "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: gzip, chunked\r\n"),
            Triple("unknown version", 400, "GET /api/health HTTP/2.5\r\nHost: 127.0.0.1\r\n"),
        )) {
            val answer = app.raw().exchange("$request\r\n")
            assertThat(answer.status).`as`(label).isEqualTo(status)
            assertThat(answer.header("connection")).`as`(label).isEqualTo("close")
            assertThat(answer.body).`as`(label).isEmpty()
            assertThat(answer.header("content-type")).`as`(label).isNull()
            assertApiHeaders(answer, label)
        }
        // Where Tomcat couldn't read the path, its answer takes the gate's headers.
        for ((label, status, request) in listOf(
            Triple("gate null byte", 400, "GET /sandbox%00 HTTP/1.1\r\nHost: 127.0.0.1\r\n"),
            Triple("gate unknown transfer coding", 400, "GET /sandbox HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: gzip\r\n"),
            Triple("control byte", 400, "GET /api/he\u0001alth HTTP/1.1\r\nHost: 127.0.0.1\r\n"),
            Triple("byte over 0x7F", 400, "GET /api/he\u00c3\u00a9alth HTTP/1.1\r\nHost: 127.0.0.1\r\n"),
            Triple("unreadable method", 400, "G(T /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\n"),
            Triple("request target", 431, "GET /api/$long HTTP/1.1\r\nHost: 127.0.0.1\r\n"),
            Triple("fragment", 400, "GET /api/health#x HTTP/1.1\r\nHost: 127.0.0.1\r\n"),
        )) {
            val answer = app.raw().exchange("$request\r\n")
            assertThat(answer.status).`as`(label).isEqualTo(status)
            assertThat(answer.header("connection")).`as`(label).isEqualTo("close")
            assertThat(answer.body).`as`(label).isEmpty()
            assertGateHeaders(answer, label)
        }
    }

    @Test
    fun `where Node's parser refused a request, Tomcat's status is the same`() {
        val long = "h".repeat(17 * 1024)
        for ((label, status, request) in listOf(
            Triple("space in the target", 400, "GET /api/he alth HTTP/1.1\r\nHost: 127.0.0.1\r\n"),
            Triple("tab in the target", 400, "GET /api/he\talth HTTP/1.1\r\nHost: 127.0.0.1\r\n"),
            Triple("control byte in the query", 400, "GET /api/health?a=\u0001 HTTP/1.1\r\nHost: 127.0.0.1\r\n"),
            Triple("UTF-8 bytes in the target", 400, "GET /api/he\u00c3\u00a9alth HTTP/1.1\r\nHost: 127.0.0.1\r\n"),
            Triple("HTTP/1.2", 400, "GET /api/health HTTP/1.2\r\nHost: 127.0.0.1\r\n"),
            Triple("HTTP/2.5", 400, "GET /api/health HTTP/2.5\r\nHost: 127.0.0.1\r\n"),
            Triple("no Host", 400, "GET /api/health HTTP/1.1\r\n"),
            Triple("target over 16 KiB", 431, "GET /api/$long HTTP/1.1\r\nHost: 127.0.0.1\r\n"),
        )) {
            assertThat(app.raw().exchange("$request\r\n").status).`as`(label).isEqualTo(status)
        }
    }

    @Test
    fun `up to 1000 header lines are taken, as Node took them, and more get 431`() {
        fun lines(count: Int) = app.raw().exchange("GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n" + "X:\r\n".repeat(count - 2) + "\r\n")
        assertThat(lines(101).status).isEqualTo(200)
        assertThat(lines(1000).status).isEqualTo(200)
        assertThat(lines(1001).status).isEqualTo(431)
    }

    @Test
    fun `Tomcat's parser differs from Node's where section 9 item 29 says`() {
        val raw = app.raw()
        for (request in listOf(
            "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: gzip, chunked\r\n\r\n0\r\n\r\n",
            "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: identity\r\n\r\n",
            "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: gzip\r\n\r\n",
            "GET /api/health HTTP/0.9\r\nHost: 127.0.0.1\r\n\r\n",
            "GET /api/health HTTP/2.0\r\nHost: 127.0.0.1\r\n\r\n",
            "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nHost: 127.0.0.1\r\n\r\n",
            "GET /api/health HTTP/1.1\r\nHost: my_host.example\r\n\r\n",
            "GET /api/health HTTP/1.1\r\nHost: a b\r\n\r\n",
            "GET http://other.example/api/health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
        )) {
            assertThat(raw.exchange(request).status).`as`(request).isEqualTo(400)
        }
        for (request in listOf(
            "GET /api/health HTTP/1.1\nHost: 127.0.0.1\nConnection: close\n\n",
            "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nX-A: one\r\n two\r\nConnection: close\r\n\r\n",
        )) {
            assertThat(raw.exchange(request).status).`as`(request).isEqualTo(200)
        }
        assertThat(raw.exchange("GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\n" + "X-Long: vvvvvvvv\r\n".repeat(999) + "\r\n").status).isEqualTo(431)
        assertApi404(raw.exchange("get /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"), "lowercase method")
        val noVersion = raw.send("GET /api/health\r\n\r\n".toByteArray(Charsets.ISO_8859_1))
        assertThat(noVersion.toString(Charsets.ISO_8859_1)).isEqualTo("""{"status":"ok"}""")
    }

    @Test
    fun `H3 the head is capped at 16 KiB, as Node's`() {
        fun head(total: Int): Answer {
            val start = "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nX-Pad: "
            return app.raw().exchange(start + "p".repeat(total - start.length - 4) + "\r\n\r\n")
        }
        assertThat(head(13_000).status).isEqualTo(200)
        assertThat(head(16_300).status).isEqualTo(200)
        assertThat(head(16_500).status).isEqualTo(431)
    }

    @Test
    fun `header values may hold UTF-8 bytes, as Node took them, and nothing else changes`() {
        val raw = app.raw()
        val health = raw.exchange(utf8Request("GET", "/api/stub/get", "User-Agent: caf€ MÖbile ™"))
        assertThat(health.status).isEqualTo(200)
        val signed = com.gahyki.theweb.crypto.CookieSigner(TestEnv.SECRET).sign("tok")
        val body = """{"code":"123456"}"""
        val signIn = raw.exchange(
            utf8Request(
                "POST", "/api/stub/sign-in", "Origin: ${TestEnv.ORIGIN}", "Content-Type: application/json", "Content-Length: ${body.length}",
                "User-Agent: MÖbile", "Cookie: city=Straße; better-auth.session_token=$signed",
            ) + body.toByteArray(),
        )
        assertThat(signIn.status).isEqualTo(200)
        assertThat(signIn.text).contains("\"session\":\"tok\"")
        assertGate404(raw.exchange(utf8Request("GET", "/nope", "Cookie: city=Straße — €")), "gate with a UTF-8 cookie")
        assertThat(isHeaderText("Stra\u00c3\u009fe\tcaf\u00e2\u0082\u00ac ~")).isTrue()
        for (refused in listOf("a\u0000b", "a\u0001b", "a\nb", "a\u007fb", "a\u0100b")) assertThat(isHeaderText(refused)).`as`(refused).isFalse()
    }

    @Test
    fun `characters browsers send unencoded reach an api route, as with Node, but a fragment and a path's backslash don't`() {
        val raw = app.raw()
        assertThat(raw.request("GET", "/api/stub/get?x={a}|b^c`d[e]\"<>\\f").status).isEqualTo(200)
        assertApi404(raw.request("GET", "/api/stub/get[x]"), "brackets in an api path")
        for (path in listOf("/api/health#x", "/a\\b")) {
            assertThat(raw.request("GET", path).status).`as`(path).isEqualTo(400)
        }
    }

    @Test
    fun `cookies are verified before a handler sees them`() {
        val signer = com.gahyki.theweb.crypto.CookieSigner(TestEnv.SECRET)
        val good = client.post("/api/stub/sign-in", mapOf("code" to "123456"), mapOf("Cookie" to "theme=dark; better-auth.session_token=${signer.sign("tok")}"))
        assertThat(good.text).contains("\"session\":\"tok\"")
        val forged = client.post("/api/stub/sign-in", mapOf("code" to "123456"), mapOf("Cookie" to "better-auth.session_token=tok.${"A".repeat(43)}="))
        assertThat(forged.text).contains("\"session\":null")
    }

    private companion object {
        /** Section 5.1 of docs/kotlin-backend.md, word for word. */
        val SECTION_5_1 = listOf(
            "content-security-policy" to
                "default-src 'self';base-uri 'self';font-src 'self' https: data:;form-action 'self';frame-ancestors 'self';img-src 'self' data:;" +
                "object-src 'none';script-src 'self';script-src-attr 'none';style-src 'self' https: 'unsafe-inline';upgrade-insecure-requests",
            "cross-origin-opener-policy" to "same-origin",
            "cross-origin-resource-policy" to "same-origin",
            "origin-agent-cluster" to "?1",
            "referrer-policy" to "no-referrer",
            "strict-transport-security" to "max-age=31536000; includeSubDomains",
            "x-content-type-options" to "nosniff",
            "x-dns-prefetch-control" to "off",
            "x-download-options" to "noopen",
            "x-frame-options" to "SAMEORIGIN",
            "x-permitted-cross-domain-policies" to "none",
            "x-xss-protection" to "0",
            "permissions-policy" to "camera=(), microphone=(), geolocation=()",
        )
    }

    private fun chunk(body: ByteArray): ByteArray {
        val out = java.io.ByteArrayOutputStream()
        for (part in body.toList().chunked(4000)) {
            out.write("${Integer.toHexString(part.size)}\r\n".toByteArray())
            out.write(part.toByteArray())
            out.write("\r\n".toByteArray())
        }
        out.write("0\r\n\r\n".toByteArray())
        return out.toByteArray()
    }
}
