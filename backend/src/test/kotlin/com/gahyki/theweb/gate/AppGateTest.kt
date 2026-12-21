package com.gahyki.theweb.gate

import com.gahyki.theweb.contract.AppContract
import com.gahyki.theweb.contract.AppPage
import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.crypto.CookieSigner
import com.gahyki.theweb.support.Answer
import com.gahyki.theweb.support.LogCapture
import com.gahyki.theweb.support.TestApp
import com.gahyki.theweb.support.TestDatabase
import com.gahyki.theweb.support.TestEnv
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestInstance
import java.nio.file.Files
import java.nio.file.Path

/** The TypeScript backend's gate tests, on a real Postgres. */
@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class AppGateTest {
    private val database = TestDatabase.fresh().also(Accounts::anyRole)
    private val build = SiteBuild.create()
    private val app = GateSetup.with(build.app) { TestApp.start(Accounts.env(database), WithGateSetup::class.java) }
    private val accounts = Accounts(database, app)
    private val owner get() = accounts.signedIn(Accounts.Case("owner", TestEnv.OWNER_EMAIL))

    @AfterAll
    fun stop() {
        app.close()
        database.close()
        build.close()
    }

    private val other = "someone@example.com"
    private val member = "member@example.com"
    private val premium = "premium@example.com"

    private val refused = listOf(
        Accounts.Case("owner", other),
        Accounts.Case("member", TestEnv.OWNER_EMAIL),
        Accounts.Case("premium", TestEnv.OWNER_EMAIL),
        Accounts.Case("admin", other),
        Accounts.Case(null, TestEnv.OWNER_EMAIL),
        Accounts.Case("owner", TestEnv.OWNER_EMAIL, twoFactorVerified = false),
        Accounts.Case("owner", TestEnv.OWNER_EMAIL, twoFactorEnabled = false),
        Accounts.Case("member", member, twoFactorVerified = false),
        Accounts.Case("member", member, twoFactorEnabled = null),
        Accounts.Case("member", member, expired = true),
        Accounts.Case("premium", premium, twoFactorVerified = false),
    )
    private val allowed = listOf(
        Accounts.Case("owner", TestEnv.OWNER_EMAIL),
        Accounts.Case("premium", premium),
        Accounts.Case("member", member),
    )

    private val paths = listOf("/", "/x", "/index.html", "/notes.txt", "/assets/x.js", "/system", "/void", "/apiary")
    private val noPage = listOf("/x", "/index.html", "/notes.txt", "/assets/x.js", "/INDEX.HTML", "/system", "/sign-in", "/void", "/apiary")

    @Test
    fun `the gate's CSP allows only its own files, nothing inline, no plugins, base or framing`() {
        val directives = GATE_CSP.split(';').map { it.trim() }.filter { it.isNotEmpty() }.associate { it.substringBefore(' ') to it.substringAfter(' ') }
        for ((name, value) in mapOf(
            "default-src" to "'self'", "script-src" to "'self'", "style-src" to "'self'", "connect-src" to "'self'",
            "form-action" to "'self'", "object-src" to "'none'", "base-uri" to "'none'", "frame-ancestors" to "'none'",
        )) {
            assertThat(directives[name]).`as`(name).isEqualTo(value)
        }
        for ((name, sources) in directives) {
            for (source in sources.split(' ').filter { it.isNotEmpty() }) {
                assertThat(source == "'self'" || source == "'none'" || (name == "img-src" && source == "data:")).`as`("$name $source").isTrue()
            }
        }
    }

    @Test
    fun `sends anyone signed out to sign-in, with none of its files`() {
        for (method in listOf("GET", "HEAD")) {
            for (path in paths) {
                for (header in listOf(null, cookie("theme=dark"))) {
                    val answer = get(app, path, *listOfNotNull(header).toTypedArray(), method = method)
                    assertToSignIn(answer, "$method $path $header")
                }
            }
        }
    }

    @Test
    fun `sends every account api-me refuses to sign-in, and lets in the owner, premium accounts and members`() {
        LogCapture().use {
            for (case in refused) {
                val session = accounts.signedIn(case)
                for (path in paths) assertToSignIn(get(app, path, cookie(session)), "$case $path")
            }
        }
        for (case in allowed) {
            val session = accounts.signedIn(case)
            val page = get(app, "/", cookie(session))
            assertThat(page.status).`as`("$case").isEqualTo(200)
            assertThat(page.text).`as`("$case").isEqualTo(LANDING)
            assertThat(page.header("content-type")).isEqualTo("text/html;charset=utf-8")
            assertThat(page.header("cache-control")).isEqualTo("no-store")
            assertGateHeaders(page, "$case", SITE_CSP)
            val head = get(app, "/", cookie(session), method = "HEAD")
            assertThat(head.status).isEqualTo(200)
            assertThat(head.text).isEmpty()
            assertThat(head.header("content-length")).isEqualTo(LANDING.toByteArray().size.toString())
            // Rechecking a held copy still meets the gate.
            for (kept in listOf("If-None-Match: ${page.header("etag")}", "If-Modified-Since: ${page.header("last-modified")}")) {
                assertToSignIn(get(app, "/", kept), "$case signed out $kept")
            }
            for (path in noPage) assertNotFound(get(app, path, cookie(session)), "$case $path")
        }
    }

    @Test
    fun `where the sandbox was, each path answers as any other unknown path, signed in or out`() {
        val sandbox = listOf("/sandbox", "/sandbox/", "/sandbox/index.html", "/sandbox-assets/index-a1.js", "/sandbox-assets/index-a1.css")
        fun same(path: String, vararg headers: String) {
            val (answer, unknown) = listOf(path, "/void").map { get(app, it, *headers) }
            val label = "$path ${headers.toList()}"
            assertThat(answer.status).`as`(label).isEqualTo(unknown.status)
            assertThat(answer.text).`as`(label).isEqualTo(unknown.text)
            assertThat(answer.headers - "date").`as`(label).isEqualTo(unknown.headers - "date")
        }
        LogCapture().use {
            for (path in sandbox) same(path)
            for (case in listOf(refused[0], refused[7]) + allowed) {
                val session = accounts.signedIn(case)
                for (path in sandbox) same(path, cookie(session))
            }
        }
        val session = owner
        for (path in sandbox) assertNotFound(get(app, path, cookie(session)), "owner $path")
    }

    @Test
    fun `agrees with api-me on every account`() {
        LogCapture().use {
            for (case in refused + allowed) {
                val session = accounts.signedIn(case)
                val me = get(app, "/api/me", cookie(session))
                assertThat(get(app, "/", cookie(session)).status == 200).`as`("$case").isEqualTo(me.status == 200)
            }
        }
    }

    @Test
    fun `serves no file but the landing, however the path is spelled`() {
        val session = owner
        for (path in listOf(
            "/notes.txt",
            "/assets/x.js",
            "/index.html",
            "/assets/../notes.txt",
            "/assets/%2e%2e/notes.txt",
            "/assets/..%2fnotes.txt",
            "/assets/%2E%2E%2Fnotes.txt",
            "/../secret.txt",
            "/%2e%2e/secret.txt",
            "/..%5csecret.txt",
            "/assets/",
            "/assets",
            "/assets//x.js/",
            "/notes.txt%00",
            "//notes.txt",
        )) {
            val answer = get(app, path, cookie(session))
            assertThat(answer.status).`as`(path).isIn(400, 404)
            assertThat(answer.text).`as`(path).doesNotContain(NOTES).doesNotContain(SECRET_FILE).doesNotContain(LANDING)
            assertThat(answer.header("location")).`as`(path).isNull()
        }
    }

    @Test
    fun `H22 other spellings of the landing are 404, signed in, and refused spellings are 404 even signed out`() {
        val session = owner
        assertThat(get(app, "/", cookie(session)).status).isEqualTo(200)
        val refusedSpellings = listOf("//", "/;v=1", "/.", "/a/..", "/%2F")
        for (path in listOf("/index.html", "/%69ndex.html") + refusedSpellings) {
            val answer = get(app, path, cookie(session))
            assertThat(answer.status).`as`(path).isEqualTo(404)
            assertThat(answer.text).`as`(path).isEqualTo("Not found.")
            assertGateHeaders(answer, path)
        }
        for (path in refusedSpellings) assertNotFound(get(app, path), "signed out $path")
        // A query string is ignored.
        assertThat(get(app, "/?x=1", cookie(session)).text).isEqualTo(LANDING)
    }

    @Test
    fun `H22 a request body on a gate path is 400 with the gate's headers`() {
        val session = owner
        for (headers in listOf(listOf("Content-Type: application/json"), listOf("Content-Type: text/plain"))) {
            val answer = app.raw().request("GET", "/", listOf("Host: 127.0.0.1", cookie(session)) + headers, "{}".toByteArray())
            assertThat(answer.status).isEqualTo(400)
            assertThat(answer.text).isEqualTo("Bad request.")
            assertThat(answer.header("cache-control")).isEqualTo("no-store")
            assertGateHeaders(answer, headers.toString())
        }
        val chunked = app.raw().request(
            "GET", "/", listOf("Host: 127.0.0.1", cookie(session), "Transfer-Encoding: chunked"), "2\r\n{}\r\n0\r\n\r\n".toByteArray(),
        )
        assertThat(chunked.status).isEqualTo(400)
        assertThat(chunked.text).doesNotContain(LANDING)
    }

    @Test
    fun `never redirects sign-in to itself, signed in or not`() {
        val session = owner
        for (headers in listOf(emptyList(), listOf(cookie(session)))) {
            val answer = get(app, "/sign-in", *headers.toTypedArray())
            assertNotFound(answer, "/sign-in $headers")
        }
    }

    @Test
    fun `answers only GET and HEAD, signed in or not`() {
        val session = owner
        for (method in listOf("POST", "PUT", "PATCH", "DELETE", "OPTIONS")) {
            for (headers in listOf(emptyList(), listOf(cookie(session)))) {
                for (path in listOf("/", "/void")) {
                    val answer = get(app, path, *headers.toTypedArray(), method = method)
                    assertThat(answer.status).`as`("$method $path").isEqualTo(404)
                    assertThat(answer.text).`as`("$method $path").doesNotContain(LANDING)
                    assertGateHeaders(answer, "$method $path")
                }
            }
        }
    }

    @Test
    fun `leaves api to the API's JSON 404`() {
        val session = owner
        for (path in listOf("/api", "/api/", "/api/x", "/API/x", "/api/index.html")) {
            for (headers in listOf(emptyList(), listOf(cookie(session)))) {
                val answer = get(app, path, *headers.toTypedArray())
                assertThat(answer.status).`as`(path).isEqualTo(404)
                assertThat(answer.text).`as`(path).isEqualTo("""{"error":"Not found."}""")
                assertThat(answer.header("content-security-policy")).`as`(path).isNotEqualTo(GATE_CSP)
            }
        }
    }

    @Test
    fun `decides the same whatever Host or X-Forwarded-Host says`() {
        val session = accounts.signedIn(Accounts.Case("member", member))
        val hosts = listOf("app.gahyki.com", "www.gahyki.com", "app.localhost:4176", "site.localhost:4176")
        val forged = hosts.flatMap { listOf(listOf("Host: $it"), listOf("Host: 127.0.0.1", "X-Forwarded-Host: $it"), listOf("Host: $it", "X-Forwarded-Host: $it")) }
        val proxied = GateSetup.with(build.app) { TestApp.start(Accounts.env(database, mapOf("TRUST_PROXY_HOPS" to "1")), WithGateSetup::class.java) }
        proxied.use {
            for (target in listOf(app, proxied)) {
                for (headers in forged) {
                    for (path in listOf("/", "/void")) assertToSignIn(target.raw().request("GET", path, headers), "$headers $path")
                    assertThat(target.raw().request("GET", "/", headers + cookie(session)).text).`as`("$headers").isEqualTo(LANDING)
                    assertNotFound(target.raw().request("GET", "/void", headers + cookie(session)), "$headers /void")
                }
            }
        }
    }

    @Test
    fun `without the site's build, still sends anyone signed out to sign-in, and after the check is 503 for the landing alone`() {
        GateSetup.with(build.empty) { TestApp.start(Accounts.env(database), WithGateSetup::class.java) }.use { unbuilt ->
            for (path in listOf("/", "/x")) assertToSignIn(get(unbuilt, path), path)
            val session = owner
            for ((path, text) in listOf("/" to "The app isn't built.", "/x" to "Not found.")) {
                val answer = get(unbuilt, path, cookie(session))
                assertThat(answer.status).`as`(path).isEqualTo(if (text == "Not found.") 404 else 503)
                assertThat(answer.text).`as`(path).isEqualTo(text)
                assertThat(answer.header("cache-control")).`as`(path).isEqualTo("no-store")
                assertGateHeaders(answer, path)
            }
        }
    }

    @Test
    fun `with no build given, reads the one contract-app-json names under the working directory`() {
        TestApp.start(Accounts.env(database)).use { defaults ->
            assertThat(defaults.bean<GateBuild>().dir).isEqualTo(Path.of("").toAbsolutePath().resolve("dist"))
            assertThat(AppContract.current.appDir).isEqualTo("dist")
        }
        // The same directory, read from a base the test controls.
        val landing = GateBuild.under(build.root, AppContract.current)
        assertThat(landing.current()).isNull()
        Files.createDirectories(build.root.resolve("dist"))
        Files.writeString(build.root.resolve("dist/index.html"), LANDING)
        assertThat(landing.current()!!.index.bytes.toString(Charsets.UTF_8)).isEqualTo(LANDING)
    }

    @Test
    fun `a build that appears after the start is served, and a rebuild's page replaces the old one`() {
        val later = Files.createTempDirectory("gate-later-")
        try {
            val site = later.resolve("app")
            GateSetup.with(site) { TestApp.start(Accounts.env(database), WithGateSetup::class.java) }.use { gate ->
                val session = owner
                assertThat(get(gate, "/", cookie(session)).status).isEqualTo(503)
                Files.createDirectories(site)
                Files.writeString(site.resolve("index.html"), LANDING)
                assertThat(get(gate, "/", cookie(session)).text).isEqualTo(LANDING)

                Files.writeString(site.resolve("index.html"), "$LANDING<!-- b2 -->")
                assertThat(get(gate, "/", cookie(session)).text).isEqualTo("$LANDING<!-- b2 -->")

                Files.delete(site.resolve("index.html"))
                assertThat(get(gate, "/", cookie(session)).text).isEqualTo("The app isn't built.")
            }
        } finally {
            later.toFile().deleteRecursively()
        }
    }

    @Test
    fun `never serves a file through a link`() {
        val root = Files.createTempDirectory("gate-links-")
        try {
            val outside = Files.createDirectories(root.resolve("outside"))
            Files.writeString(outside.resolve("index.html"), LANDING)
            val site = Files.createDirectories(root.resolve("app"))
            Files.createSymbolicLink(site.resolve("index.html"), outside.resolve("index.html"))
            GateSetup.with(site) { TestApp.start(Accounts.env(database), WithGateSetup::class.java) }.use { gate ->
                val landing = get(gate, "/", cookie(owner))
                assertThat(landing.status).isEqualTo(503)
                assertThat(landing.text).isEqualTo("The app isn't built.")
            }
            assertThat(GateBuild(site).current()).isNull()
            assertThat(GateBuild(outside).current()).isNotNull()
        } finally {
            root.toFile().deleteRecursively()
        }
    }

    @Test
    fun `the landing carries a strong ETag and Last-Modified, answers 304 to either, and ignores Range`() {
        val session = owner
        val page = get(app, "/", cookie(session))
        val etag = page.header("etag")!!
        assertThat(etag).matches("\"[0-9a-f]{32}\"")
        assertThat(page.header("last-modified")).matches("[A-Z][a-z]{2}, \\d{2} [A-Z][a-z]{2} \\d{4} \\d{2}:\\d{2}:\\d{2} GMT")
        assertThat(page.header("accept-ranges")).isNull()
        for (held in listOf("If-None-Match: $etag", "If-None-Match: W/$etag", "If-None-Match: \"other\", $etag", "If-Modified-Since: ${page.header("last-modified")}")) {
            val again = get(app, "/", cookie(session), held)
            assertThat(again.status).`as`(held).isEqualTo(304)
            assertThat(again.text).`as`(held).isEmpty()
            assertThat(again.header("cache-control")).`as`(held).isEqualTo("no-store")
            assertThat(again.header("etag")).`as`(held).isEqualTo(etag)
            assertGateHeaders(again, held, SITE_CSP)
        }
        for (stale in listOf("If-None-Match: \"other\"", "If-Modified-Since: Thu, 01 Jan 1970 00:00:00 GMT", "If-Modified-Since: not a date")) {
            assertThat(get(app, "/", cookie(session), stale).status).`as`(stale).isEqualTo(200)
        }
        val ranged = get(app, "/", cookie(session), "Range: bytes=0-3")
        assertThat(ranged.status).isEqualTo(200)
        assertThat(ranged.text).isEqualTo(LANDING)
        assertThat(ranged.header("content-range")).isNull()
    }

    @Test
    fun `is 503 when the session can't be read, with no Location`() {
        val session = owner
        LogCapture().use { logs ->
            app.database.failing = true
            try {
                for (path in listOf("/", "/void")) {
                    val answer = get(app, path, cookie(session))
                    assertThat(answer.status).`as`(path).isEqualTo(503)
                    assertThat(answer.text).isEqualTo("Sign-in is unavailable.")
                    assertThat(answer.header("cache-control")).isEqualTo("no-store")
                    assertThat(answer.header("location")).isNull()
                }
            } finally {
                app.database.failing = false
            }
            assertThat(logs.contains("Session check failed.")).isTrue()
        }
    }

    @Test
    fun `is 503 without sign-in settings, cookie or not`() {
        GateSetup.with(build.app) { TestApp.start(emptyMap(), WithGateSetup::class.java) }.use { off ->
            for (headers in listOf(emptyList(), listOf(cookie("better-auth.session_token=${CookieSigner(TestEnv.SECRET).sign("token-1")}")))) {
                for (path in listOf("/", "/x", "/void")) {
                    val answer = get(off, path, *headers.toTypedArray())
                    assertThat(answer.status).`as`("$headers $path").isEqualTo(503)
                    assertThat(answer.text).isEqualTo("Sign-in is unavailable.")
                    assertThat(answer.header("cache-control")).isEqualTo("no-store")
                    assertThat(answer.header("location")).isNull()
                    assertGateHeaders(answer, path)
                }
            }
        }
    }

    @Test
    fun `H15 a made-up or badly signed cookie under any name makes no database call`() {
        val site = "https://app.example"
        val env = Accounts.env(database, mapOf("BETTER_AUTH_URL" to site, "APP_ORIGIN" to site))
        GateSetup.with(build.app) { TestApp.start(env, WithGateSetup::class.java) }.use { secure ->
            val name = "__Secure-better-auth.session_token"
            for (value in listOf(
                "better-auth.session_token=x",
                "$name=x",
                "$name=x.forged",
                "$name=${CookieSigner("another secret of the same kind, made up!").sign("x")}",
                "__Secure-better-auth.two_factor=x",
                "__Secure-better-auth.session_data=x",
            )) {
                secure.database.reset()
                assertToSignIn(get(secure, "/", cookie(value)), value)
                assertThat(secure.database.connections).`as`(value).isZero()
            }
            // Validly signed, so the session is looked up, and none is found.
            secure.database.reset()
            assertToSignIn(get(secure, "/", cookie("$name=${CookieSigner(TestEnv.SECRET).sign("x")}")), "signed")
            assertThat(secure.database.connections).isPositive()
        }
    }

    @Test
    fun `the menu holds each page from its minimum role up, the landing opens for every account, and a page's path opens nothing`() {
        fun pages(minimum: Role) = listOf(
            AppPage("https://archive.gahyki.com/start", "Archive", "Its card's line.", minimum),
            AppPage("/notes", "Notes", "Short notes.", minimum),
        )
        val cards = """{"href":"https://archive.gahyki.com/start","label":"Archive","description":"Its card's line."},""" +
            """{"href":"/notes","label":"Notes","description":"Short notes."}"""
        val cases = listOf(
            Triple("member", pages(Role.MEMBER), mapOf("owner" to true, "premium" to true, "member" to true)),
            Triple("premium", pages(Role.PREMIUM), mapOf("owner" to true, "premium" to true, "member" to false)),
            Triple("owner", pages(Role.OWNER), mapOf("owner" to true, "premium" to false, "member" to false)),
            Triple("no pages", emptyList(), mapOf("owner" to false, "premium" to false, "member" to false)),
        )
        for ((minimum, appPages, opens) in cases) {
            GateSetup.with(build.app, appPages) { TestApp.start(Accounts.env(database), WithGateSetup::class.java) }.use { gate ->
                val who = Accounts(database, gate)
                val sessions = mapOf(
                    "owner" to who.signedIn(Accounts.Case("owner", TestEnv.OWNER_EMAIL)),
                    "premium" to who.signedIn(Accounts.Case("premium", premium)),
                    "member" to who.signedIn(Accounts.Case("member", member)),
                )
                for ((role, session) in sessions) {
                    val label = "$minimum: $role"
                    assertThat(get(gate, "/", cookie(session)).text).`as`(label).isEqualTo(LANDING)
                    assertNotFound(get(gate, "/notes", cookie(session)), "$label /notes")
                    val menu = get(gate, "/api/me", cookie(session)).text
                    assertThat(menu).`as`(label).endsWith(""""menu":[${if (opens[role]!!) cards else ""}]}""")
                }
                for (path in listOf("/", "/notes")) assertToSignIn(get(gate, path), "$minimum: signed out $path")
            }
        }
    }

    @Test
    fun `every page in contract-app-json on the app host opens for the owner, so none is listed that the gate doesn't serve`() {
        val session = owner
        for (page in AppContract.current.pages.filter { it.href.startsWith("/") }) {
            assertThat(get(app, page.href, cookie(session)).status).`as`(page.href).isEqualTo(200)
        }
    }
}
