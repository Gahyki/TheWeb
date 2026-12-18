package com.gahyki.theweb.gate

import com.gahyki.theweb.contract.AppContract
import com.gahyki.theweb.contract.AppPage
import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.crypto.CookieSigner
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
    private val build = SandboxBuild.create()
    private val app = GateSetup.with(build.app, build.sandbox) { TestApp.start(Accounts.env(database), WithGateSetup::class.java) }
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

    private val pages = listOf(
        "/", "/sandbox", "/sandbox-assets/x.js", "/x", "/index.html", "/sandbox/", "/sandbox-assets/missing.js", "/system", "/void", "/apiary",
    )
    private val noPage = listOf(
        "/x", "/index.html", "/notes.txt", "/sandbox/", "/sandbox/index.html", "/SANDBOX", "/Sandbox-Assets/x.js",
        "/sandbox-assets/missing.js", "/system", "/sign-in", "/void", "/apiary",
    )

    @Test
    fun `the sandbox's CSP allows only its own files, nothing inline, no plugins, base or framing`() {
        val directives = SANDBOX_CSP.split(';').map { it.trim() }.filter { it.isNotEmpty() }.associate { it.substringBefore(' ') to it.substringAfter(' ') }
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
            for (path in pages) {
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
                for (path in pages) assertToSignIn(get(app, path, cookie(session)), "$case $path")
            }
        }
        for (case in allowed) {
            val session = accounts.signedIn(case)
            for ((path, body, csp) in listOf(Triple("/", LANDING, SITE_CSP), Triple("/sandbox", PAGE, SANDBOX_CSP))) {
                val page = get(app, path, cookie(session))
                assertThat(page.status).`as`("$case $path").isEqualTo(200)
                assertThat(page.text).`as`("$case $path").isEqualTo(body)
                assertThat(page.header("content-type")).isEqualTo("text/html;charset=utf-8")
                assertThat(page.header("cache-control")).isEqualTo("no-store")
                assertGateHeaders(page, "$case $path", csp)
                val head = get(app, path, cookie(session), method = "HEAD")
                assertThat(head.status).isEqualTo(200)
                assertThat(head.text).isEmpty()
                assertThat(head.header("content-length")).isEqualTo(body.toByteArray().size.toString())
            }
            val script = get(app, "/sandbox-assets/x.js", cookie(session))
            assertThat(script.status).`as`("$case").isEqualTo(200)
            assertThat(script.text).isEqualTo(SCRIPT)
            assertThat(script.header("content-type")).isEqualTo("text/javascript;charset=utf-8")
            assertThat(script.header("cache-control")).isEqualTo("no-store")
            assertGateHeaders(script, "$case")
            // Rechecking a held copy still meets the gate.
            for (kept in listOf("If-None-Match: ${script.header("etag")}", "If-Modified-Since: ${script.header("last-modified")}")) {
                assertToSignIn(get(app, "/sandbox-assets/x.js", kept), "$case signed out $kept")
            }
            for (path in noPage) assertNotFound(get(app, path, cookie(session)), "$case $path")
        }
    }

    @Test
    fun `agrees with api-me on every account`() {
        LogCapture().use {
            for (case in refused + allowed) {
                val session = accounts.signedIn(case)
                val me = get(app, "/api/me", cookie(session))
                for (path in listOf("/", "/sandbox")) {
                    assertThat(get(app, path, cookie(session)).status == 200).`as`("$case $path").isEqualTo(me.status == 200)
                }
            }
        }
    }

    @Test
    fun `serves no file outside sandbox-assets, however the path is spelled`() {
        val session = owner
        for (path in listOf(
            "/notes.txt",
            "/sandbox-assets/../notes.txt",
            "/sandbox-assets/%2e%2e/notes.txt",
            "/sandbox-assets/..%2fnotes.txt",
            "/sandbox-assets/%2E%2E%2Fnotes.txt",
            "/sandbox-assets/../../secret.txt",
            "/sandbox-assets/%2e%2e/%2e%2e/secret.txt",
            "/sandbox-assets/..%5c..%5csecret.txt",
            "/sandbox-assets/.hidden",
            "/sandbox-assets/%2ehidden",
            "/sandbox-assets/.hidden.js",
            "/sandbox-assets/-x.css",
            "/sandbox-assets/_x.js",
            "/sandbox-assets/",
            "/sandbox-assets",
            "/sandbox-assets//x.js/",
            "/sandbox-assets/x.js%00",
            "//sandbox-assets/x.js",
        )) {
            val answer = get(app, path, cookie(session))
            assertThat(answer.status).`as`(path).isIn(400, 404)
            assertThat(answer.text).`as`(path).doesNotContain(NOTES).doesNotContain(SECRET_FILE).doesNotContain(SCRIPT)
            assertThat(answer.header("location")).`as`(path).isNull()
        }
    }

    @Test
    fun `H22 non-canonical spellings of a real file are 404, signed in, and refused spellings are 404 even signed out`() {
        val session = owner
        assertThat(get(app, "/sandbox-assets/x.js", cookie(session)).status).isEqualTo(200)
        for (path in listOf("/sandbox-assets//x.js", "/sandbox-assets/%78.js", "/sandbox-assets/x%2Ejs", "/%73andbox", "/sandbox%2F", "/sandbox-assets/x.js;v=1")) {
            val answer = get(app, path, cookie(session))
            assertThat(answer.status).`as`(path).isEqualTo(404)
            assertThat(answer.text).`as`(path).isEqualTo("Not found.")
            assertGateHeaders(answer, path)
        }
        for (path in listOf("/sandbox-assets//x.js", "//sandbox", "/sandbox;x", "/a/../sandbox")) {
            assertNotFound(get(app, path), "signed out $path")
        }
        // A query string is ignored.
        assertThat(get(app, "/?x=1", cookie(session)).text).isEqualTo(LANDING)
        assertThat(get(app, "/sandbox?x=1", cookie(session)).text).isEqualTo(PAGE)
    }

    @Test
    fun `H22 a request body on a gate path is 400 with the gate's headers`() {
        val session = owner
        for (headers in listOf(listOf("Content-Type: application/json"), listOf("Content-Type: text/plain"))) {
            val answer = app.raw().request("GET", "/sandbox", listOf("Host: 127.0.0.1", cookie(session)) + headers, "{}".toByteArray())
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
                for (path in listOf("/", "/sandbox", "/sandbox-assets/x.js")) {
                    val answer = get(app, path, *headers.toTypedArray(), method = method)
                    assertThat(answer.status).`as`("$method $path").isEqualTo(404)
                    assertThat(answer.text).`as`("$method $path").doesNotContain(PAGE).doesNotContain(SCRIPT).doesNotContain(LANDING)
                    assertGateHeaders(answer, "$method $path")
                }
            }
        }
    }

    @Test
    fun `leaves api to the API's JSON 404`() {
        val session = owner
        for (path in listOf("/api", "/api/", "/api/x", "/API/x", "/api/sandbox-assets/x.js")) {
            for (headers in listOf(emptyList(), listOf(cookie(session)))) {
                val answer = get(app, path, *headers.toTypedArray())
                assertThat(answer.status).`as`(path).isEqualTo(404)
                assertThat(answer.text).`as`(path).isEqualTo("""{"error":"Not found."}""")
                assertThat(answer.header("content-security-policy")).`as`(path).isNotEqualTo(SANDBOX_CSP)
            }
        }
    }

    @Test
    fun `decides the same whatever Host or X-Forwarded-Host says`() {
        val session = accounts.signedIn(Accounts.Case("member", member))
        val hosts = listOf("app.gahyki.com", "www.gahyki.com", "app.localhost:4176", "site.localhost:4176")
        val forged = hosts.flatMap { listOf(listOf("Host: $it"), listOf("Host: 127.0.0.1", "X-Forwarded-Host: $it"), listOf("Host: $it", "X-Forwarded-Host: $it")) }
        val proxied = GateSetup.with(build.app, build.sandbox) { TestApp.start(Accounts.env(database, mapOf("TRUST_PROXY_HOPS" to "1")), WithGateSetup::class.java) }
        proxied.use {
            for (target in listOf(app, proxied)) {
                for (headers in forged) {
                    for (path in listOf("/", "/sandbox", "/sandbox-assets/x.js")) {
                        assertToSignIn(target.raw().request("GET", path, headers), "$headers $path")
                    }
                    assertThat(target.raw().request("GET", "/", headers + cookie(session)).text).`as`("$headers").isEqualTo(LANDING)
                    assertThat(target.raw().request("GET", "/sandbox", headers + cookie(session)).text).`as`("$headers").isEqualTo(PAGE)
                }
            }
        }
    }

    @Test
    fun `without its builds, still sends anyone signed out to sign-in, and is 503 for each missing one after the check`() {
        GateSetup.with(build.empty, build.empty) { TestApp.start(Accounts.env(database), WithGateSetup::class.java) }.use { unbuilt ->
            for (path in listOf("/", "/sandbox", "/sandbox-assets/x.js")) assertToSignIn(get(unbuilt, path), path)
            val session = owner
            for ((path, text) in listOf(
                "/" to "The app isn't built.",
                "/sandbox" to "The sandbox isn't built.",
                "/sandbox-assets/x.js" to "The sandbox isn't built.",
                "/x" to "Not found.",
            )) {
                val answer = get(unbuilt, path, cookie(session))
                assertThat(answer.status).`as`(path).isEqualTo(if (text == "Not found.") 404 else 503)
                assertThat(answer.text).`as`(path).isEqualTo(text)
                assertThat(answer.header("cache-control")).`as`(path).isEqualTo("no-store")
                assertGateHeaders(answer, path)
            }
        }
        // Each page needs only its own build.
        val session = owner
        GateSetup.with(build.app, build.empty) { TestApp.start(Accounts.env(database), WithGateSetup::class.java) }.use { noSandbox ->
            assertThat(get(noSandbox, "/", cookie(session)).text).isEqualTo(LANDING)
            assertThat(get(noSandbox, "/sandbox", cookie(session)).status).isEqualTo(503)
        }
        GateSetup.with(build.empty, build.sandbox) { TestApp.start(Accounts.env(database), WithGateSetup::class.java) }.use { noApp ->
            assertThat(get(noApp, "/sandbox", cookie(session)).text).isEqualTo(PAGE)
            assertThat(get(noApp, "/", cookie(session)).status).isEqualTo(503)
        }
    }

    @Test
    fun `with no builds given, reads the ones contract-app-json names under the working directory`() {
        TestApp.start(Accounts.env(database)).use { defaults ->
            val builds = defaults.bean<GateBuilds>()
            val here = Path.of("").toAbsolutePath()
            assertThat(builds.app.dir).isEqualTo(here.resolve("dist"))
            assertThat(builds.sandbox.dir).isEqualTo(here.resolve("build/sandbox"))
            assertThat(AppContract.current.appDir).isEqualTo("dist")
            assertThat(AppContract.current.sandboxDir).isEqualTo("build/sandbox")
        }
        // The same directories, read from a base the test controls.
        val builds = GateBuilds.under(build.root, AppContract.current)
        assertThat(builds.app.current()).isNull()
        Files.createDirectories(build.root.resolve("dist"))
        Files.writeString(build.root.resolve("dist/index.html"), LANDING)
        assertThat(builds.app.current()!!.index.bytes.toString(Charsets.UTF_8)).isEqualTo(LANDING)
    }

    @Test
    fun `a build that appears after the start is served, and a rebuild's new files replace the old ones`() {
        val later = Files.createTempDirectory("gate-later-")
        try {
            val sandbox = later.resolve("sandbox")
            val site = later.resolve("app")
            GateSetup.with(site, sandbox) { TestApp.start(Accounts.env(database), WithGateSetup::class.java) }.use { gate ->
                val session = owner
                assertThat(get(gate, "/", cookie(session)).status).isEqualTo(503)
                assertThat(get(gate, "/sandbox", cookie(session)).status).isEqualTo(503)
                Files.createDirectories(sandbox.resolve("sandbox-assets"))
                Files.createDirectories(site)
                Files.writeString(sandbox.resolve("sandbox-assets/index-a1.js"), SCRIPT)
                Files.writeString(sandbox.resolve("index.html"), PAGE)
                Files.writeString(site.resolve("index.html"), LANDING)
                assertThat(get(gate, "/", cookie(session)).text).isEqualTo(LANDING)
                assertThat(get(gate, "/sandbox", cookie(session)).text).isEqualTo(PAGE)
                assertThat(get(gate, "/sandbox-assets/index-a1.js", cookie(session)).text).isEqualTo(SCRIPT)

                // A rebuild, as `vite build --watch` makes it: new names, a new index.html.
                Files.delete(sandbox.resolve("sandbox-assets/index-a1.js"))
                Files.writeString(sandbox.resolve("sandbox-assets/index-b2.js"), "$SCRIPT // b2")
                Files.writeString(sandbox.resolve("sandbox-assets/index-b2.css"), "p { color: red; }")
                Files.writeString(sandbox.resolve("index.html"), "$PAGE<!-- b2 -->")
                assertThat(get(gate, "/sandbox", cookie(session)).text).isEqualTo("$PAGE<!-- b2 -->")
                assertNotFound(get(gate, "/sandbox-assets/index-a1.js", cookie(session)), "old asset")
                assertThat(get(gate, "/sandbox-assets/index-b2.js", cookie(session)).text).isEqualTo("$SCRIPT // b2")
                val css = get(gate, "/sandbox-assets/index-b2.css", cookie(session))
                assertThat(css.header("content-type")).isEqualTo("text/css;charset=utf-8")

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
            val outside = Files.createDirectories(root.resolve("outside/assets"))
            Files.writeString(root.resolve("outside/index.html"), LANDING)
            Files.writeString(outside.resolve("y.js"), SECRET_FILE)
            val site = Files.createDirectories(root.resolve("app"))
            Files.createSymbolicLink(site.resolve("index.html"), root.resolve("outside/index.html"))
            val sandbox = Files.createDirectories(root.resolve("sandbox/sandbox-assets"))
            Files.writeString(root.resolve("sandbox/index.html"), PAGE)
            Files.writeString(sandbox.resolve("real.js"), SCRIPT)
            Files.createSymbolicLink(sandbox.resolve("linked.js"), outside.resolve("y.js"))
            GateSetup.with(site, root.resolve("sandbox")) { TestApp.start(Accounts.env(database), WithGateSetup::class.java) }.use { gate ->
                val session = owner
                val landing = get(gate, "/", cookie(session))
                assertThat(landing.status).isEqualTo(503)
                assertThat(landing.text).isEqualTo("The app isn't built.")
                assertThat(get(gate, "/sandbox", cookie(session)).text).isEqualTo(PAGE)
                assertThat(get(gate, "/sandbox-assets/real.js", cookie(session)).text).isEqualTo(SCRIPT)
                assertNotFound(get(gate, "/sandbox-assets/linked.js", cookie(session)), "a linked asset")
            }
            // A linked sandbox-assets folder, and a linked sandbox index.html.
            val linkedFolder = Files.createDirectories(root.resolve("folder"))
            Files.writeString(linkedFolder.resolve("index.html"), PAGE)
            Files.createSymbolicLink(linkedFolder.resolve("sandbox-assets"), outside)
            assertThat(GateBuild(linkedFolder, "sandbox-assets").current()!!.assets).isEmpty()
            val linkedPage = Files.createDirectories(root.resolve("page/sandbox-assets"))
            Files.writeString(linkedPage.resolve("real.js"), SCRIPT)
            Files.createSymbolicLink(root.resolve("page/index.html"), root.resolve("sandbox/index.html"))
            assertThat(GateBuild(root.resolve("page"), "sandbox-assets").current()).isNull()
        } finally {
            root.toFile().deleteRecursively()
        }
    }

    @Test
    fun `files carry a strong ETag and Last-Modified, answer 304 to either, and ignore Range`() {
        val session = owner
        val script = get(app, "/sandbox-assets/x.js", cookie(session))
        val etag = script.header("etag")!!
        assertThat(etag).matches("\"[0-9a-f]{32}\"")
        assertThat(script.header("last-modified")).matches("[A-Z][a-z]{2}, \\d{2} [A-Z][a-z]{2} \\d{4} \\d{2}:\\d{2}:\\d{2} GMT")
        assertThat(script.header("accept-ranges")).isNull()
        for (held in listOf("If-None-Match: $etag", "If-None-Match: W/$etag", "If-None-Match: \"other\", $etag", "If-Modified-Since: ${script.header("last-modified")}")) {
            val again = get(app, "/sandbox-assets/x.js", cookie(session), held)
            assertThat(again.status).`as`(held).isEqualTo(304)
            assertThat(again.text).`as`(held).isEmpty()
            assertThat(again.header("cache-control")).`as`(held).isEqualTo("no-store")
            assertThat(again.header("etag")).`as`(held).isEqualTo(etag)
            assertGateHeaders(again, held)
        }
        for (stale in listOf("If-None-Match: \"other\"", "If-Modified-Since: Thu, 01 Jan 1970 00:00:00 GMT", "If-Modified-Since: not a date")) {
            assertThat(get(app, "/sandbox-assets/x.js", cookie(session), stale).status).`as`(stale).isEqualTo(200)
        }
        val ranged = get(app, "/sandbox-assets/x.js", cookie(session), "Range: bytes=0-3")
        assertThat(ranged.status).isEqualTo(200)
        assertThat(ranged.text).isEqualTo(SCRIPT)
        assertThat(ranged.header("content-range")).isNull()
        val landing = get(app, "/", cookie(session), "If-None-Match: ${get(app, "/", cookie(session)).header("etag")}")
        assertThat(landing.status).isEqualTo(304)
        assertGateHeaders(landing, "landing 304", SITE_CSP)
    }

    @Test
    fun `is 503 when the session can't be read, with no Location`() {
        val session = owner
        LogCapture().use { logs ->
            app.database.failing = true
            try {
                for (path in listOf("/", "/sandbox")) {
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
        GateSetup.with(build.app, build.sandbox) { TestApp.start(emptyMap(), WithGateSetup::class.java) }.use { off ->
            for (headers in listOf(emptyList(), listOf(cookie("better-auth.session_token=${CookieSigner(TestEnv.SECRET).sign("token-1")}")))) {
                for (path in listOf("/", "/sandbox", "/void")) {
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
        GateSetup.with(build.app, build.sandbox) { TestApp.start(env, WithGateSetup::class.java) }.use { secure ->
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
    fun `a page, its files and its menu item open only from its minimum role up, and the landing for every account`() {
        fun sandbox(minimum: Role) = listOf(AppPage("/sandbox", "Sandbox", "Its card's line.", minimum))
        val cases = listOf(
            Triple("member", sandbox(Role.MEMBER), mapOf("owner" to true, "premium" to true, "member" to true)),
            Triple("premium", sandbox(Role.PREMIUM), mapOf("owner" to true, "premium" to true, "member" to false)),
            Triple("owner", sandbox(Role.OWNER), mapOf("owner" to true, "premium" to false, "member" to false)),
            Triple("no pages", emptyList(), mapOf("owner" to false, "premium" to false, "member" to false)),
        )
        for ((minimum, appPages, opens) in cases) {
            GateSetup.with(build.app, build.sandbox, appPages) { TestApp.start(Accounts.env(database), WithGateSetup::class.java) }.use { gate ->
                val who = Accounts(database, gate)
                val sessions = mapOf(
                    "owner" to who.signedIn(Accounts.Case("owner", TestEnv.OWNER_EMAIL)),
                    "premium" to who.signedIn(Accounts.Case("premium", premium)),
                    "member" to who.signedIn(Accounts.Case("member", member)),
                )
                for ((role, session) in sessions) {
                    val label = "$minimum: $role"
                    assertThat(get(gate, "/", cookie(session)).text).`as`(label).isEqualTo(LANDING)
                    for ((path, body) in listOf("/sandbox" to PAGE, "/sandbox-assets/x.js" to SCRIPT)) {
                        val answer = get(gate, path, cookie(session))
                        assertThat(answer.status).`as`("$label $path").isEqualTo(if (opens[role]!!) 200 else 404)
                        assertThat(answer.text).`as`("$label $path").isEqualTo(if (opens[role]!!) body else "Not found.")
                        assertGateHeaders(answer, "$label $path")
                    }
                    val menu = get(gate, "/api/me", cookie(session)).text
                    val card = """{"href":"/sandbox","label":"Sandbox","description":"Its card's line."}"""
                    assertThat(menu).`as`(label).endsWith(""""menu":[${if (opens[role]!!) card else ""}]}""")
                }
                // Signed out, every path is the same 302, so none tells which pages exist.
                for (path in listOf("/", "/sandbox", "/sandbox-assets/x.js")) assertToSignIn(get(gate, path), "$minimum: signed out $path")
            }
        }
    }

    @Test
    fun `every page in contract-app-json opens for the owner, so none is listed without its route and build in the gate`() {
        val session = owner
        for (page in AppContract.current.pages) {
            assertThat(get(app, page.path, cookie(session)).status).`as`(page.path).isEqualTo(200)
        }
    }
}
