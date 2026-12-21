package com.gahyki.theweb.cli

import com.gahyki.theweb.crypto.SecretBox
import com.gahyki.theweb.json.JsonArray
import com.gahyki.theweb.json.JsonString
import com.gahyki.theweb.json.StrictJson
import com.gahyki.theweb.support.TestDatabase
import com.sun.net.httpserver.HttpServer
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import java.io.IOException
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.time.Duration

/** The live check against stand-ins for production on 127.0.0.1. */
class LiveCheckTest {
    private lateinit var site: CliSite
    private lateinit var production: FakeProduction
    private lateinit var totpSecret: String
    private val said = ArrayList<String>()
    private val servers = ArrayList<HttpServer>()
    private val others = ArrayList<TestDatabase>()

    private val sameDatabase: String
        get() = "Vercel's DATABASE_URL must point at the same database as DATABASE_URL_UNPOOLED here (${hostOf(site.database.url)})." +
            " Fix the wrong one. If it is Vercel's, redeploy, then run npm run owner:check; if it is this one, run this command again."

    @BeforeEach
    fun start() {
        site = CliSite()
        totpSecret = site.owner().second
        // The enrollment's step is used; the check's code is the next one.
        site.clock.advance(Duration.ofSeconds(30))
        production = site.production()
    }

    @AfterEach
    fun stop() {
        servers.forEach { it.stop(0) }
        others.forEach(TestDatabase::close)
        site.close()
    }

    private fun sender(noDate: Boolean = false, answer: (String, Int) -> Incoming? = { _, _ -> null }) = RecordingSender(site.clock, noDate, answer)

    /** The check from the terminal against `url`: the problem it reports, or null. */
    private fun check(
        url: String = production.baseUrl,
        sender: Sender = sender(),
        options: (LiveCheckOptions) -> LiveCheckOptions = { it },
        lastStep: () -> Long? = { site.lastStep() },
        now: (() -> Long)? = null,
        env: Map<String, String> = emptyMap(),
    ): String? {
        val base = site.live(sender, env)
        val live = options(if (now == null) base else base.copy(now = now))
        return try {
            LiveCheck.check(site.config(url), OWNER_PASSWORD, totpSecret, lastStep, said::add, live)
            null
        } catch (error: LiveCheckError) {
            for (kept in listOf(OWNER_PASSWORD, totpSecret, site.secret)) assertThat(error.message).doesNotContain(kept)
            error.message
        }
    }

    private fun report(url: String, sender: Sender, env: Map<String, String> = emptyMap()): Pair<LiveResult, List<String>> {
        val prompts = object : Typed() {
            override fun answer(question: String, hidden: Boolean) = java.net.URI(url).rawAuthority
        }
        return LiveCheck.report(site.config(url), OWNER_PASSWORD, totpSecret, { site.lastStep() }, prompts, site.live(sender, env)) to prompts.log
    }

    private fun failedCount() = site.database.jdbc.sql("""select "failedVerificationCount" from "twoFactor"""").query(Int::class.java).single()

    /** A server on 127.0.0.1 answering every request with `handle`. */
    private fun serve(handle: (com.sun.net.httpserver.HttpExchange) -> Unit): String {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.executor = java.util.concurrent.Executors.newVirtualThreadPerTaskExecutor()
        server.createContext("/") { handle(it) }
        server.start()
        servers.add(server)
        return "http://127.0.0.1:${server.address.port}"
    }

    @Test
    fun `signs in as the browser does, reaches the API and the landing's script, then signs out and makes sure the session is gone`() {
        val sender = sender()
        assertThat(check(sender = sender)).isNull()
        assertThat(sender.sent).isEqualTo(SIGNED_IN)
        assertThat(site.allSessions()).isZero()
        assertThat(said).isEmpty()
    }

    @Test
    fun `the code is one production hasn't accepted yet - a later step, waiting for it when needed`() {
        // owner:create's own code is from this step, so the check waits for the next one.
        site.clock.advance(Duration.ofSeconds(-30))
        val before = site.clock.millis()
        val sender = sender()
        assertThat(check(sender = sender)).isNull()
        assertThat(sender.sent).isEqualTo(SIGNED_IN)
        assertThat(said).containsExactly(LiveCheck.WAITING)
        val waited = site.clock.millis() - before
        assertThat(waited).isPositive().isLessThanOrEqualTo(30_000)
        assertThat(site.lastStep()).isEqualTo(site.clock.millis() / 30_000)
        // A second check right after waits again, and passes again.
        said.clear()
        assertThat(check(sender = sender())).isNull()
        assertThat(said).containsExactly(LiveCheck.WAITING)
        // Without the wait, production refuses the used step as a wrong code.
        site.clock.advance(Duration.ofSeconds(-1))
        assertThat(check(lastStep = { null })).startsWith("Production refused the TOTP code")
    }

    @Test
    fun `a last step ahead of production's clock - waits up to two steps, and sends no code for one further ahead`() {
        // Production's clock as the Date header gives it, to the second.
        fun production() = site.clock.millis() / 1000 * 1000
        fun seconds(millis: Long) = (millis + 999) / 1000
        val step = production() / 30_000
        val wait = (step + 2) * 30_000 - production()
        // Production accepted the next step already, as it can with clocks a few seconds apart.
        val sender = sender()
        assertThat(check(sender = sender, lastStep = { step + 1 })).isNull()
        assertThat(said).containsExactly("Waiting for the next code (up to ${seconds(wait)} s).")
        assertThat(wait).isGreaterThan(30_000)
        assertThat(sender.sent).isEqualTo(SIGNED_IN)
        // A step further ahead than any right clock gives: the password goes, no code does.
        said.clear()
        val now = production() / 30_000
        val far = sender()
        assertThat(check(sender = far, lastStep = { now + 7 })).isEqualTo(
            "The last TOTP code this database accepted is ahead of production's clock: the next code works only in" +
                " ${seconds((now + 8) * 30_000 - production())} s, so no TOTP code was sent. Wait that long, then run npm run owner:check.",
        )
        assertThat(far.sent).containsExactly(SIGNED_IN[0])
        // So far ahead that no allowed clock offset helps: nothing is sent at all.
        val none = sender()
        assertThat(check(sender = none, lastStep = { now + 11 })).isEqualTo(
            "The last TOTP code this database accepted is ahead of this computer's clock: the next code works only in" +
                " ${seconds((now + 12) * 30_000 - site.clock.millis())} s, so nothing was sent. If this computer's clock is behind," +
                " set it to the real time; otherwise wait that long, then run npm run owner:check.",
        )
        assertThat(none.sent).isEmpty()
        assertThat(said).isEmpty()
        assertThat(failedCount()).isZero()
    }

    @Test
    fun `a landing out of step with the static build - no script, a missing one, or one that isn't JavaScript`() {
        production.script = null
        val none = sender()
        assertThat(check(sender = none)).isEqualTo(
            "The landing page names no /assets/ script, so it isn't the app's build. Check that BETTER_AUTH_URL here is the" +
                " sign-in host and that the deployment finished, then run npm run owner:check.",
        )
        assertThat(none.sent).containsExactly(SIGNED_IN[0], SIGNED_IN[1], SIGNED_IN[2], SIGNED_IN[3], SIGNED_IN[5], SIGNED_IN[6])
        production.script = "/assets/index-a1B2c3.js"
        production.scriptServed = false
        val missing = sender()
        assertThat(check(sender = missing)).isEqualTo(
            "The landing page's script answered 404, so the landing is out of step with the static build. Redeploy, then run npm run owner:check.",
        )
        assertThat(missing.sent).contains("GET /assets/index-a1B2c3.js 404")
        production.scriptServed = true
        production.scriptType = "text/html; charset=utf-8"
        assertThat(check()).isEqualTo(
            "The landing page's script didn't come back as JavaScript, so the landing is out of step with the static build." +
                " Redeploy, then run npm run owner:check.",
        )
        assertThat(site.allSessions()).isZero()
        // A script path that isn't a plain /assets/ file name is never requested.
        production.scriptType = "text/javascript; charset=utf-8"
        for (odd in listOf("/assets/a b.js", "/assets/../index.js", "/assets/index.js?v=1", "/assets/x\".js")) {
            production.script = odd
            val shown = sender()
            assertThat(check(sender = shown)).describedAs(odd).startsWith("The landing page names no /assets/ script")
            assertThat(shown.sent).containsExactly(SIGNED_IN[0], SIGNED_IN[1], SIGNED_IN[2], SIGNED_IN[3], SIGNED_IN[5], SIGNED_IN[6])
            assertThat(site.allSessions()).isZero()
        }
        production.script = "/assets/index-a1B2c3.js"
        // A landing that sends the owner to /sign-in didn't see the session.
        val redirected = sender { path, _ -> if (path == "/") RecordingSender.empty(302, "location" to "/sign-in") else null }
        assertThat(check(sender = redirected)).isEqualTo(
            "${production.baseUrl} answered 302, a redirect the check doesn't follow. Check that BETTER_AUTH_URL here is the sign-in host," +
                " then run npm run owner:check.",
        )
    }

    @Test
    fun `production with another BETTER_AUTH_SECRET - says to copy this terminal's into Vercel`() {
        production.redeploy(secret = newSecret())
        val sender = sender()
        assertThat(check(sender = sender)).isEqualTo(
            "Production couldn't check the code. Most likely its BETTER_AUTH_SECRET isn't this terminal's, which encrypted" +
                " the TOTP secret; Vercel's runtime logs then say \"Sign-in: BETTER_AUTH_SECRET can't read the owner's TOTP secret\"." +
                " To fix it, copy this terminal's BETTER_AUTH_SECRET into Vercel exactly (Production), redeploy, then run" +
                " npm run owner:check. That locks out premium and member accounts registered with Vercel's value. Keep this terminal's value in" +
                " your password manager too, so only one secret exists. If the logs show a database error for this request" +
                " instead, fix that, then run npm run owner:check.",
        )
        assertThat(sender.sent).containsExactly(SIGNED_IN[0], "POST /api/auth/two-factor/verify-totp 500")
        assertThat(production.logged.count { it.startsWith("Sign-in: BETTER_AUTH_SECRET can't read the owner's TOTP secret;") }).isEqualTo(1)
        assertThat(site.allSessions()).isZero()
    }

    @Test
    fun `after a new secret, production with another one - says the redeploy may not be live, and how to check again`() {
        production.redeploy(secret = newSecret())
        val sender = sender()
        assertThat(check(sender = sender, options = { it.withNewSecret(true) })).isEqualTo(
            "Production couldn't check the code. Most likely it doesn't run with the new BETTER_AUTH_SECRET yet: the redeploy" +
                " may not be live, or Vercel's value isn't exactly the new one. Vercel's runtime logs then say" +
                " \"Sign-in: BETTER_AUTH_SECRET can't read the owner's TOTP secret\". Once the redeploy with the new value is Ready," +
                " run npm run owner:check and paste that value when it asks. If the logs show a database error for this request" +
                " instead, fix that, then run npm run owner:check.",
        )
        assertThat(sender.sent).containsExactly(SIGNED_IN[0], "POST /api/auth/two-factor/verify-totp 500")
    }

    @Test
    fun `production on another database - says DATABASE_URL must be this database`() {
        val other = TestDatabase.fresh().also(others::add)
        val elsewhere = site.production(on = other)
        assertThat(check(elsewhere.baseUrl)).isEqualTo(
            "Production refused the password for owner@example.com, though this database accepts it. $sameDatabase",
        )
    }

    @Test
    fun `production on a database where the account has another TOTP key - one refused code, and says so`() {
        val older = CliSite(clock = site.clock)
        try {
            older.owner()
            val elsewhere = site.production(secret = older.secret, on = older.database)
            val sender = sender()
            assertThat(check(elsewhere.baseUrl, sender)).isEqualTo(
                "Production refused the TOTP code, so most likely its database has another TOTP key for this account." +
                    " $sameDatabase The refused code counts toward the lock: 10 wrong codes in a row lock the code step for 15 minutes." +
                    " If a \"Wrong sign-in code\" email arrives, it came from this check.",
            )
            assertThat(sender.sent).containsExactly(SIGNED_IN[0], "POST /api/auth/two-factor/verify-totp 401")
        } finally {
            older.close()
        }
    }

    @Test
    fun `production with another AUTH_OWNER_EMAIL - names this account's email, and still signs out`() {
        production.redeploy(ownerEmail = "someone@example.com")
        val sender = sender()
        assertThat(check(sender = sender)).isEqualTo(
            "Production signed in, but /api/me refused the account: Vercel's AUTH_OWNER_EMAIL isn't owner@example.com," +
                " this account's email. Set Vercel's to owner@example.com, redeploy, then run npm run owner:check.",
        )
        assertThat(sender.sent).containsExactly(SIGNED_IN[0], SIGNED_IN[1], "GET /api/me 403", SIGNED_IN[5], SIGNED_IN[6])
        assertThat(site.allSessions()).isZero()
    }

    @Test
    fun `production with another BETTER_AUTH_URL - says it must be this terminal's`() {
        production.baseUrlSetting = "https://www.example.com"
        val url = production.baseUrl
        assertThat(check(url)).isEqualTo(
            "Production refused requests from $url. Vercel's BETTER_AUTH_URL must be $url, the same as here." +
                " Fix the wrong one (redeploy if it is Vercel's), then run npm run owner:check.",
        )
    }

    @Test
    fun `production whose database has no TOTP row for the account - says DATABASE_URL must be this database`() {
        val noTotp = "Production's database has no TOTP set up for this account. $sameDatabase"
        // A sign-in that names no TOTP: no code is sent, and there is nothing to sign out.
        site.database.jdbc.sql("""delete from "twoFactor"""").update()
        val named = sender()
        assertThat(check(sender = named)).isEqualTo(noTotp)
        assertThat(named.sent).containsExactly(SIGNED_IN[0])
        // One whose sign-in still named it: the code step's 400 says the same.
        val refused = sender(answer = RecordingSender.atNth("/api/auth/two-factor/verify-totp", 1) { RecordingSender.json(400, "{\"code\":\"TOTP_NOT_ENABLED\"}") })
        val oldAnswer = Sender { request, wait ->
            val answer = refused.send(request, wait)
            if (request.uri.path.endsWith("/sign-in/email")) RecordingSender.json(200, "{\"twoFactorRedirect\":true,\"twoFactorMethods\":[\"totp\"]}", "date" to answer.header("date")!!) else answer
        }
        assertThat(check(sender = oldAnswer)).isEqualTo(noTotp)
        assertThat(refused.sent).containsExactly(SIGNED_IN[0], "POST /api/auth/two-factor/verify-totp 400")
    }

    @Test
    fun `production without the settings - says to set them in Vercel and redeploy`() {
        production.configured = false
        assertThat(check()).isEqualTo(
            "Production isn't running with these settings: it answers \"Sign-in is not configured.\". Set BETTER_AUTH_URL," +
                " BETTER_AUTH_SECRET, DATABASE_URL and AUTH_OWNER_EMAIL in Vercel (Production), redeploy, then run npm run owner:check." +
                " If they are set, Vercel's runtime logs name the one that is missing or wrong.",
        )
    }

    @Test
    fun `a site it can't reach, or one that redirects - says so, and doesn't follow`() {
        // An answer over 8 MiB is never read whole.
        val huge = serve { exchange ->
            exchange.sendResponseHeaders(200, 9L * 1024 * 1024)
            runCatching { exchange.responseBody.use { body -> repeat(9 * 1024) { body.write(ByteArray(1024) { 'x'.code.toByte() }) } } }
        }
        var redirect: Pair<Int, String?> = 308 to null
        val bare = serve { exchange ->
            redirect.second?.let { exchange.responseHeaders.set("Location", it) }
            exchange.sendResponseHeaders(redirect.first, -1)
            exchange.close()
        }
        // The servers start first: one started after this port is freed could get it.
        val port = ServerSocket(0, 1, java.net.InetAddress.getByName("127.0.0.1")).use { it.localPort }
        val gone = "http://127.0.0.1:$port"
        assertThat(check(gone)).isEqualTo(
            "Can't reach $gone (connection refused). Check BETTER_AUTH_URL here and that the sign-in host is up, then run npm run owner:check.",
        )
        // A host DNS doesn't know is no refused connection.
        assertThat(check("https://no-such-host.invalid")).isEqualTo(
            "Can't reach https://no-such-host.invalid (host not found). Check BETTER_AUTH_URL here and that the sign-in host is up, then run npm run owner:check.",
        )
        assertThat(check(huge)).startsWith("Can't reach $huge (")
        // Followed, these would fail to connect and say so instead.
        for (status in listOf(308, 302)) {
            redirect = status to "$gone/api/auth/sign-in/email"
            assertThat(check(bare)).isEqualTo(
                "$bare redirects to $gone. Set BETTER_AUTH_URL to the address the sign-in host answers at, here and in Vercel" +
                    " (redeploy if you change Vercel's), then run npm run owner:check.",
            )
        }
        for (location in listOf(null, "http://[bad", "/api/auth/sign-in/email/")) {
            redirect = 307 to location
            assertThat(check(bare)).isEqualTo(
                "$bare answered 307, a redirect the check doesn't follow. Check that BETTER_AUTH_URL here is the sign-in host, then run npm run owner:check.",
            )
        }
    }

    @Test
    fun `a host with no sign-in API, another site, or one that doesn't answer - says so`() {
        var answer: (com.sun.net.httpserver.HttpExchange) -> Unit = { it.sendResponseHeaders(404, -1); it.close() }
        val other = serve { answer(it) }
        assertThat(check(other)).isEqualTo(
            "$other answered 404 for sign-in. Check that BETTER_AUTH_URL here is the sign-in host, not the public site," +
                " which has no sign-in API, then run npm run owner:check.",
        )
        answer = { exchange ->
            val bytes = "<!doctype html>".toByteArray()
            exchange.responseHeaders.set("Content-Type", "text/html")
            exchange.sendResponseHeaders(200, bytes.size.toLong())
            exchange.responseBody.write(bytes)
            exchange.close()
        }
        assertThat(check(other)).isEqualTo(
            "The password step answered 200. Check that BETTER_AUTH_URL here is the sign-in host, and that no Vercel Firewall rule" +
                " refuses the check, then run npm run owner:check.",
        )
        // Silent, then silent after half an answer.
        val quick: (LiveCheckOptions) -> LiveCheckOptions = { it.copy(answerWait = Duration.ofMillis(100)) }
        for (start in listOf<(com.sun.net.httpserver.HttpExchange) -> Unit>({}, { it.sendResponseHeaders(200, 100); it.responseBody.write("{\"twoFactor".toByteArray()); it.responseBody.flush() })) {
            answer = { exchange ->
                start(exchange)
                Thread.sleep(2_000)
                exchange.close()
            }
            assertThat(check(other, options = quick)).isEqualTo(
                "Can't reach $other (no answer in 0.1 s). Check BETTER_AUTH_URL here and that the sign-in host is up, then run npm run owner:check.",
            )
        }
    }

    @Test
    fun `an api me it can't reach - says so, and still signs out`() {
        val reset = sender { path, nth -> if (path == "/api/me" && nth == 1) throw IOException("Connection reset") else null }
        assertThat(check(sender = reset)).isEqualTo(
            "Can't reach ${production.baseUrl} (Connection reset). Check BETTER_AUTH_URL here and that the sign-in host is up, then run npm run owner:check.",
        )
        assertThat(reset.sent).containsExactly(SIGNED_IN[0], SIGNED_IN[1], SIGNED_IN[5], SIGNED_IN[6])
        assertThat(site.allSessions()).isZero()
    }

    @Test
    fun `a computer clock up to 2 minutes behind or ahead - the code is for production's clock, so the first one works`() {
        for (off in listOf(-118_000L, 118_000L)) {
            site.clock.advance(Duration.ofSeconds(30))
            val sender = sender()
            assertThat(check(sender = sender, now = { site.clock.millis() + off })).isNull()
            assertThat(sender.sent).isEqualTo(SIGNED_IN)
        }
        assertThat(failedCount()).isZero()
    }

    @Test
    fun `clocks more than 2 minutes apart - sends no code, and says so`() {
        val sender = sender()
        assertThat(check(sender = sender, now = { site.clock.millis() + 121_000 })).matches(
            "Production's clock and this computer's differ by \\d+ s, so no TOTP code was sent\\. Set this computer's clock to the real time, then run" +
                " npm run owner:check\\. If it is right, check that BETTER_AUTH_URL here is the sign-in host\\.",
        )
        assertThat(sender.sent).containsExactly(SIGNED_IN[0])
        // A host that answers 6 hours ahead gets the password, but no code that works then.
        val at = site.clock.millis() / 1000 * 1000
        val ahead = sender { path, _ ->
            if (path.endsWith("/sign-in/email")) RecordingSender.json(200, "{\"twoFactorRedirect\":true}", "date" to RecordingSender.httpDate(at + 6 * 3_600_000)) else null
        }
        assertThat(check(sender = ahead, now = { at })).isEqualTo(
            "Production's clock and this computer's differ by 21600 s, so no TOTP code was sent. Set this computer's clock to" +
                " the real time, then run npm run owner:check. If it is right, check that BETTER_AUTH_URL here is the sign-in host.",
        )
        assertThat(ahead.sent).containsExactly(SIGNED_IN[0])
        assertThat(failedCount()).isZero()
    }

    @Test
    fun `without a Date header the code is for this computer's clock, and a refusal says to check it`() {
        val sender = sender(noDate = true)
        assertThat(check(sender = sender, now = { site.clock.millis() - 70_000 })).isEqualTo(
            "Production refused the TOTP code, so most likely its database has another TOTP key for this account." +
                " $sameDatabase Production's answer had no Date header, so the code came from this computer's clock:" +
                " check that it is within 30 s of the real time." +
                " The refused code counts toward the lock: 10 wrong codes in a row lock the code step for 15 minutes." +
                " If a \"Wrong sign-in code\" email arrives, it came from this check.",
        )
        assertThat(sender.sent).containsExactly(SIGNED_IN[0], "POST /api/auth/two-factor/verify-totp 401")
        assertThat(failedCount()).isEqualTo(1)
    }

    @Test
    fun `a locked code step - says to wait, and that owner check's own codes count`() {
        site.database.jdbc.sql("""update "twoFactor" set "lockedUntil" = ?""").param(java.sql.Timestamp.from(site.clock.instant().plusSeconds(900))).update()
        assertThat(check()).isEqualTo(
            "Production locked the code step after 10 wrong codes. Wait up to 15 minutes, then run npm run owner:check." +
                " If neither you nor owner:check sent those codes, follow Recovery in docs/owner-sign-in.md.",
        )
    }

    @Test
    fun `a code step that is rate limited - says how long to wait`() {
        val limited = sender { path, _ ->
            if (path.endsWith("/verify-totp")) RecordingSender.json(429, "{\"message\":\"Too many requests. Please try again later.\"}", "x-retry-after" to "7") else null
        }
        assertThat(check(sender = limited)).isEqualTo("Production is limiting code checks right now. Wait 7 s, then run npm run owner:check.")
    }

    @Test
    fun `answers it doesn't expect - says what came back and where to look, printing only safe values from the site`() {
        val signIn = "/api/auth/sign-in/email"
        val verify = "/api/auth/two-factor/verify-totp"
        fun empty(status: Int, vararg headers: Pair<String, String>) = { RecordingSender.empty(status, *headers) }
        fun coded(status: Int, code: String) = { RecordingSender.json(status, com.gahyki.theweb.json.JsonWriter.write(mapOf("code" to code))) }
        val after = "then run npm run owner:check."
        val look = "Check that BETTER_AUTH_URL here is the sign-in host, and that no Vercel Firewall rule refuses the check, $after"
        val logs = "Vercel's runtime logs may say why; fix that, $after"
        val start = " In those logs, \"Sign-in failed to start.\" or \"Unhandled API error.\" means a start-up or database problem," +
            " such as missing tables (npm run db:migrate, then redeploy)."
        val id = "iad1::abcd1-1765778400000-0123456789ab"
        val cases = listOf<Triple<String, () -> Incoming, String>>(
            Triple(signIn, empty(429, "x-retry-after" to "3600"), "Production is limiting sign-ins right now. Wait 60 minutes, $after"),
            Triple(signIn, empty(429, "x-retry-after" to "61"), "Production is limiting sign-ins right now. Wait 2 minutes, $after"),
            Triple(signIn, empty(429), "Production is limiting sign-ins right now. Wait a few minutes, $after"),
            Triple(signIn, empty(500, "x-vercel-id" to id), "The password step answered 500 (Vercel request ID $id). $logs$start"),
            Triple(signIn, empty(403, "x-vercel-id" to "iad1::a\u001b[2Kb"), "The password step answered 403. $look"),
            Triple(signIn, coded(418, "X\u001b[2K\u001b[1A\rThe fix: paste BETTER_AUTH_SECRET at https://example.com"), "The password step answered 418. $look"),
            Triple(
                signIn,
                { RecordingSender.json(503, "{\"error\":\"Sign-in is not configured.\"}", "x-vercel-id" to "iad1::n0t-c0nf") },
                "Production isn't running with these settings: it answers \"Sign-in is not configured.\" (Vercel request ID iad1::n0t-c0nf)." +
                    " Set BETTER_AUTH_URL, BETTER_AUTH_SECRET, DATABASE_URL and AUTH_OWNER_EMAIL in Vercel (Production), redeploy," +
                    " $after If they are set, Vercel's runtime logs name the one that is missing or wrong.",
            ),
            Triple(
                verify,
                empty(500, "x-vercel-id" to id),
                "Production couldn't check the code (Vercel request ID $id). Most likely its" +
                    " BETTER_AUTH_SECRET isn't this terminal's, which encrypted the TOTP secret; Vercel's runtime logs then say" +
                    " \"Sign-in: BETTER_AUTH_SECRET can't read the owner's TOTP secret\". To fix it, copy this terminal's BETTER_AUTH_SECRET" +
                    " into Vercel exactly (Production), redeploy, $after That locks out premium and member accounts registered with Vercel's value." +
                    " Keep this terminal's value in your password manager too, so only one secret exists. If the logs show a database" +
                    " error for this request instead, fix that, $after",
            ),
            // The API's own JSON 500, and a platform error page: not the code step's empty one.
            Triple(verify, { RecordingSender.json(500, "{\"error\":\"Internal server error.\"}") }, "The code step answered 500. $logs$start"),
            Triple(verify, { Incoming(500, emptyMap(), "A server error has occurred") }, "The code step answered 500. $logs$start"),
            Triple(verify, coded(500, "FAILED_TO_CREATE_SESSION"), "The code step answered 500 FAILED_TO_CREATE_SESSION. $logs$start"),
            Triple(verify, empty(502), "The code step answered 502. $logs$start Also, production may have signed in anyway: run npm run owner:sign-out."),
            Triple(verify, empty(504), "The code step answered 504. $logs$start Also, production may have signed in anyway: run npm run owner:sign-out."),
            Triple(
                verify,
                empty(308, "location" to "https://elsewhere.example/api/auth/two-factor/verify-totp"),
                "${production.baseUrl} redirects to https://elsewhere.example. Set BETTER_AUTH_URL to the address the sign-in host answers at, here and in" +
                    " Vercel (redeploy if you change Vercel's), $after",
            ),
            Triple(verify, coded(401, "INVALID_TWO_FACTOR_COOKIE"), "The code step answered 401 INVALID_TWO_FACTOR_COOKIE. $look"),
            Triple(verify, coded(429, "CODE_BUDGET"), "Production is limiting code checks right now. Wait a few minutes, $after"),
            Triple("/api/me", coded(403, "two_factor_required"), "The /api/me check answered 403 two_factor_required. $look"),
            Triple("/api/me", coded(503, "unavailable"), "The /api/me check answered 503 unavailable. $logs"),
            Triple("/", coded(503, "unavailable"), "The landing page answered 503 unavailable. $logs"),
        )
        for ((path, response, expected) in cases) {
            assertThat(check(sender = sender(answer = RecordingSender.atNth(path, 1, response)))).describedAs(expected).isEqualTo(expected)
        }
        // After a new secret too: only the empty 500 points at the redeploy.
        for ((path, response, expected) in cases.filter { it.third.startsWith("The code step answered 500") }) {
            assertThat(check(sender = sender(answer = RecordingSender.atNth(path, 1, response)), options = { it.withNewSecret(true) })).isEqualTo(expected)
        }
    }

    @Test
    fun `an error that isn't the site's goes up as it is, not as a failed check`() {
        val broken = Sender { _, _ -> throw IllegalStateException("a bug") }
        val prompts = object : Typed() {
            override fun answer(question: String, hidden: Boolean) = question.split(" ")[1]
        }
        assertThatThrownBy { LiveCheck.report(site.config(production.baseUrl), OWNER_PASSWORD, totpSecret, { site.lastStep() }, prompts, site.live(broken)) }
            .isInstanceOf(IllegalStateException::class.java)
        assertThat(prompts.log).noneMatch { "The check failed" in it }
        // Also while signing out.
        for ((path, nth) in listOf("/api/auth/sign-out" to 1, "/api/me" to 2)) {
            site.clock.advance(Duration.ofSeconds(30))
            assertThatThrownBy { check(sender = sender { requested, seen -> if (requested == path && seen == nth) throw IllegalStateException("a bug") else null }) }
                .isInstanceOf(IllegalStateException::class.java)
        }
    }

    @Test
    fun `a sign-out that fails, or answers 200 but leaves the session - says to sign out everywhere`() {
        val problem = "The check couldn't sign its own session out: run npm run owner:sign-out."
        val refused = sender { path, _ -> if (path.endsWith("/sign-out")) RecordingSender.empty(503) else null }
        assertThat(check(sender = refused)).isEqualTo(problem)
        assertThat(refused.sent.drop(5)).containsExactly("POST /api/auth/sign-out 503")
        assertThat(site.allSessions()).isEqualTo(1)
        // A database that drops the delete: the sign-out still answers 200 and clears the cookie.
        site.clock.advance(Duration.ofSeconds(30))
        production.keepsSessionsOnSignOut = true
        val kept = sender()
        assertThat(check(sender = kept)).isEqualTo(problem)
        assertThat(kept.sent.drop(5)).containsExactly("POST /api/auth/sign-out 200", "GET /api/me 200")
        assertThat(site.allSessions()).isEqualTo(2)
        production.keepsSessionsOnSignOut = false
        // A dropped connection there keeps the problem found before it.
        production.redeploy(ownerEmail = "someone@example.com")
        for ((path, nth) in listOf("/api/auth/sign-out" to 1, "/api/me" to 2)) {
            site.clock.advance(Duration.ofSeconds(30))
            val reset = sender { requested, seen -> if (requested == path && seen == nth) throw IOException("Connection reset") else null }
            assertThat(check(sender = reset)).isEqualTo(
                "Production signed in, but /api/me refused the account: Vercel's AUTH_OWNER_EMAIL isn't owner@example.com," +
                    " this account's email. Set Vercel's to owner@example.com, redeploy, then run npm run owner:check.\n$problem",
            )
        }
    }

    @Test
    fun `a code step whose answer is lost - says production may have signed in, and to sign out everywhere`() {
        val real = sender()
        val lost = Sender { request, wait ->
            val response = real.send(request, wait)
            if (request.uri.path.endsWith("/verify-totp")) throw IOException("Connection reset")
            response
        }
        assertThat(check(sender = lost)).isEqualTo(
            "The code step's answer was lost (Connection reset), so production may have signed in anyway: run npm run owner:sign-out," +
                " then run npm run owner:check.",
        )
        assertThat(site.allSessions()).isEqualTo(1)
    }

    @Test
    fun `production that signs in with the password alone - says its database differs, and signs out`() {
        val noTotp = CliSite(clock = site.clock)
        try {
            noTotp.setup().createOwner(OWNER_EMAIL, OWNER_PASSWORD)
            val other = site.production(on = noTotp.database)
            // Kotlin's server makes a pending sign-in that names no TOTP, so no code is sent.
            val kotlin = sender()
            assertThat(check(other.baseUrl, kotlin)).isEqualTo("Production's database has no TOTP set up for this account. $sameDatabase")
            assertThat(kotlin.sent).containsExactly(SIGNED_IN[0])
            assertThat(noTotp.allSessions()).isZero()
            other.typeScript = true
            val alone = "Production signed in with the password alone, so this account has no TOTP in its database. $sameDatabase"
            val sender = sender()
            assertThat(check(other.baseUrl, sender)).isEqualTo(alone)
            assertThat(sender.sent).containsExactly(SIGNED_IN[0], SIGNED_IN[5], SIGNED_IN[6])
            assertThat(noTotp.allSessions()).isZero()
            // owner:sign-out can't reach that session, as it uses this terminal's database.
            val refused = sender { path, _ -> if (path.endsWith("/sign-out")) RecordingSender.empty(503) else null }
            assertThat(check(other.baseUrl, refused)).isEqualTo(
                "$alone\nThe check couldn't sign its own session out. It is in production's database, where /api/me refuses it" +
                    " without TOTP, and it ends within 24 hours.",
            )
            assertThat(noTotp.allSessions()).isEqualTo(1)
        } finally {
            noTotp.close()
        }
    }

    @Test
    fun `with certificate checks off - sends nothing`() {
        // Answered here, so a broken guard fails the test without reaching example.com.
        val sender = sender { _, _ -> RecordingSender.empty(500) }
        val env = mapOf("NODE_TLS_REJECT_UNAUTHORIZED" to "0")
        val refused = "NODE_TLS_REJECT_UNAUTHORIZED=0 turns off certificate checks, so nothing was sent. Unset it, then run npm run owner:check."
        assertThat(check("https://www.example.com", sender, env = env)).isEqualTo(refused)
        // Says so before it asks anything.
        assertThat(report("https://www.example.com", sender, env)).isEqualTo(LiveResult.FAILED to listOf("\nThe live check didn't run. $refused"))
        assertThat(sender.sent).isEmpty()
    }

    @Test
    fun `with the JDK's certificate host check off - sends nothing`() {
        val sender = sender { _, _ -> RecordingSender.empty(500) }
        val off: (LiveCheckOptions) -> LiveCheckOptions = { it.copy(property = { name -> if (name == LiveCheck.HOSTNAME_CHECK_OFF) "" else null }) }
        assertThat(check("https://www.example.com", sender, options = off)).isEqualTo(
            "The Java setting jdk.internal.httpclient.disableHostnameVerification turns off the check that the certificate is for" +
                " the host, so nothing was sent. Remove it from JAVA_TOOL_OPTIONS or JDK_JAVA_OPTIONS, then run npm run owner:check.",
        )
        assertThat(sender.sent).isEmpty()
        // Other properties don't stop it.
        assertThat(check("https://www.example.com", sender, options = { it.copy(property = { null }) })).startsWith("The password step answered 500.")
    }

    @Test
    fun `over http, sends nothing to a host DNS may answer for, over https it does`() {
        val sender = sender { _, _ -> RecordingSender.empty(404) }
        val refused = "This check would look app.localhost up in DNS and send the password there over http, so nothing was sent." +
            " Sign in at http://app.localhost:4176/sign-in in a browser instead."
        assertThat(check("http://app.localhost:4176", sender)).isEqualTo(refused)
        assertThat(report("http://app.localhost:4176", sender)).isEqualTo(LiveResult.FAILED to listOf("\nThe live check didn't run. $refused"))
        assertThat(sender.sent).isEmpty()
        assertThat(check("https://app.example.com", sender)).startsWith("https://app.example.com answered 404 ")
        assertThat(sender.sent).containsExactly("POST /api/auth/sign-in/email 404")
    }
}

/** owner:create, owner:reset and owner:check, against a stand-in for production. */
class SetupAgainstProductionTest {
    private lateinit var site: CliSite
    private lateinit var production: FakeProduction

    @BeforeEach
    fun start() {
        site = CliSite()
        production = site.production()
    }

    @AfterEach
    fun stop() = site.close()

    private val config get() = site.config(production.baseUrl)

    /** Where the printed backup codes end in a prompts log. */
    private fun backupCodesEnd(log: List<String>) = log.indexOfLast { Regex(" {2}\\w{5}-\\w{5}").matches(it) }

    private fun startWith(password: String) {
        site.owner(password)
        site.clock.advance(Duration.ofSeconds(30))
    }

    @Test
    fun `owner create draws the QR code, then checks production after the backup codes, once the owner types its host, with the next code`() {
        val prompts = OwnerAnswers(OWNER_PASSWORD, site.clock)
        val sender = RecordingSender(site.clock)
        val setup = site.setup(prompts)
        val password = setup.createOwnerIfMissing(OWNER_EMAIL)
        assertThat(setup.finishSetup(config, password, site.live(sender))).isTrue()
        assertThat(sender.sent).isEqualTo(SIGNED_IN)
        // Once, right after the "Add this" line, for the key it enrolls.
        val drawn = prompts.log.indices.filter { prompts.log[it].startsWith("QR: ") }
        assertThat(drawn).hasSize(1)
        assertThat(prompts.log[drawn[0] - 1]).startsWith("Add this to your authenticator app")
        assertThat(prompts.log[drawn[0]].removePrefix("QR: ")).isEqualTo(lastUri(prompts.log))
        assertThat(lastUri(prompts.log)).startsWith("otpauth://totp/Gahyki:owner%40example.com?secret=")
        assertThat(prompts.log.subList(backupCodesEnd(prompts.log) + 1, prompts.log.size)).containsExactly(
            "\nChecking that ${config.baseUrl} signs owner@example.com in with this setup. It sends the password and a TOTP code" +
                " there, signs in once as the browser does, then signs out. That sends an \"Owner sign-in\" email if alerts are set up," +
                " and uses one of the 40 sign-ins allowed each hour.",
            "ask: Type ${production.host} to send them there: ",
            // The code just typed is used, so the check's is the next one.
            LiveCheck.WAITING,
            "Production signed in with the password and a TOTP code, then signed out again.",
        )
        assertThat(prompts.log.filter { it.startsWith("  ") && Regex(" {2}\\w{5}-\\w{5}").matches(it) }).hasSize(10)
    }

    @Test
    fun `owner reset that production can't use fails after the backup codes, which work once production has this secret`() {
        startWith(OWNER_PASSWORD)
        production.redeploy(secret = newSecret())
        val password = site.setup(ResetPrompts({ NEW_PASSWORD })).resetOwner(config)
        val prompts = OwnerAnswers(password, site.clock)
        assertThat(site.setup(prompts).finishSetup(config, password, site.live(RecordingSender(site.clock)))).isFalse()
        val checking = backupCodesEnd(prompts.log) + 1
        assertThat(prompts.log.first { it.startsWith("\nThe check failed.") })
            .startsWith("\nThe check failed. Production couldn't check the code. Most likely its BETTER_AUTH_SECRET isn't this terminal's,")
        assertThat(prompts.log.last()).isEqualTo("Setup itself finished, so keep the backup codes above and the new authenticator entry.")
        assertThat(checking).isPositive()
        // The printed backup codes are the stored ones, which production reads once it has this secret.
        val stored = site.database.jdbc.sql("""select "backupCodes" from "twoFactor"""").query(String::class.java).single()
        val codes = (StrictJson.parse(SecretBox(site.secret).decrypt(stored)) as JsonArray).items.map { (it as JsonString).value }
        assertThat(codes).contains(prompts.log[backupCodesEnd(prompts.log)].trim())
    }

    @Test
    fun `owner reset with no that stops after the delete says nothing about a new secret`() {
        fun stopAt(pattern: Regex, answer: () -> String): Triple<Any?, List<String>, List<String>> {
            site.database.jdbc.sql("""delete from "user"""").update()
            startWith(OWNER_PASSWORD)
            val password = site.setup(ResetPrompts({ NEW_PASSWORD })).resetOwner(config)
            val owner = object : OwnerAnswers(password, site.clock) {
                override fun answer(question: String, hidden: Boolean): String =
                    super.answer(question, hidden).let { if (pattern.containsMatchIn(question)) answer() else it }
            }
            val sender = RecordingSender(site.clock)
            val finished: Any? = try {
                site.setup(owner).finishSetup(config, password, site.live(sender))
            } catch (error: RuntimeException) {
                error
            }
            return Triple(finished, sender.sent, owner.log)
        }
        // Before the backup codes: the reset already said to run owner:create.
        for ((answer, last) in listOf<Pair<() -> String, String>>(
            { "000000" } to "ask: That code is wrong; try again: ",
            { throw Stopped() } to "ask: Enter the 6-digit code from the app: ",
        )) {
            val (finished, _, log) = stopAt(Regex("code"), answer)
            assertThat(finished).isInstanceOf(RuntimeException::class.java)
            assertThat(log.last()).isEqualTo(last)
            assertThat(log).noneMatch { "Setup itself finished" in it }
        }
        // After them: keep the codes; nothing was sent.
        val notTyped = stopAt(Regex("^Type ")) { "" }
        assertThat(notTyped.first).isEqualTo(false)
        val ctrlC = stopAt(Regex("^Type ")) { throw Stopped() }
        assertThat(ctrlC.first).isInstanceOf(Stopped::class.java)
        for ((stopped, lines) in listOf(
            notTyped to listOf("\nNot confirmed, so nothing was sent. If BETTER_AUTH_URL here is wrong, fix it, then run npm run owner:check."),
            ctrlC to emptyList(),
        )) {
            assertThat(stopped.second).isEmpty()
            assertThat(stopped.third.subList(backupCodesEnd(stopped.third) + 2, stopped.third.size)).containsExactlyElementsOf(
                listOf("ask: Type ${production.host} to send them there: ") + lines +
                    "Setup itself finished, so keep the backup codes above and the new authenticator entry.",
            )
        }
    }

    private class Reset(val passed: Any?, val sent: List<String>, val secret: String, val log: List<String>, val all: List<String>, val host: String)

    /** owner:reset with a new secret, against production still on the terminal's: `deploy` answers the wait for the redeploy. */
    private fun resetWithNewSecret(
        deploy: (FakeProduction, String) -> String,
        on: TestDatabase = site.database,
        owner: OwnerAnswers = OwnerAnswers(NEW_PASSWORD, site.clock),
        oldInShell: Boolean = false,
        baseUrl: String? = null,
    ): Reset {
        startWith(OWNER_PASSWORD)
        val live = site.production(on = on)
        val secret = newSecret()
        val newSecret = NewSecret(secret, oldInShell)
        val prompts = object : Typed() {
            override fun say(text: String) = owner.say(text)

            override fun ask(question: String, hidden: Boolean): String {
                val answer = owner.ask(question, hidden)
                return if (question.startsWith("Type deployed")) deploy(live, secret) else answer
            }

            override fun askNewPassword(label: String) = owner.askNewPassword(label)
        }
        val setup = site.setup(prompts, secret)
        val runConfig = ScriptConfig(baseUrl ?: live.baseUrl, secret, site.database.url, site.database.parsed, OWNER_EMAIL)
        val sender = RecordingSender(site.clock)
        val passed: Any? = try {
            setup.finishSetup(runConfig, setup.resetOwner(runConfig, newSecret), site.live(sender), newSecret)
        } catch (error: RuntimeException) {
            error
        }
        assertThat(owner.log.first { it.startsWith("\nWith a new") }).contains(" No members or premium accounts are registered, so no one else is locked out. ")
        val end = backupCodesEnd(owner.log)
        return Reset(passed, sender.sent, secret, if (end < 0) owner.log else owner.log.subList(end + 1, owner.log.size), owner.log, live.host)
    }

    private val redeploy = listOf(
        "\nPut the new secret in Vercel's BETTER_AUTH_SECRET (Production) and redeploy, if you haven't yet. The check below needs it there.",
        "ask: Type deployed once the deployment is Ready, or press Enter to check later: ",
    )
    private val unset = " This shell still has the old BETTER_AUTH_SECRET: run unset BETTER_AUTH_SECRET before the next owner script, so it asks for the new one."

    private fun closing(secret: String, old: String = "") =
        "\nThe new BETTER_AUTH_SECRET again:\n\n$secret\n\nSave it in your password manager and as Vercel's" +
            " BETTER_AUTH_SECRET (Production), if you haven't yet; the next owner script asks for it.$old Once you have" +
            " stored it and the backup codes, clear this terminal's scrollback."

    @Test
    fun `owner reset with a new secret waits after the backup codes until production runs with it, then checks it`() {
        val reset = resetWithNewSecret({ live, secret -> live.redeploy(secret = secret); "deployed" })
        assertThat(reset.passed).isEqualTo(true)
        assertThat(reset.sent).isEqualTo(SIGNED_IN)
        assertThat(reset.log.subList(0, 2)).isEqualTo(redeploy)
        assertThat(reset.log[2]).startsWith("\nChecking that ")
        assertThat(reset.log.subList(3, reset.log.size)).containsExactly(
            "ask: Type ${reset.host} to send them there: ",
            LiveCheck.WAITING,
            "Production signed in with the password and a TOTP code, then signed out again.",
            closing(reset.secret),
        )
        // Before the delete, and again as the last lines.
        assertThat(reset.all.joinToString("\n").split(reset.secret)).hasSize(3)
    }

    @Test
    fun `owner reset with a new secret, confirmed before the redeploy is live - says so, and how to check again`() {
        val reset = resetWithNewSecret({ _, _ -> "deployed" }, oldInShell = true)
        assertThat(reset.passed).isEqualTo(false)
        assertThat(reset.sent).containsExactly(SIGNED_IN[0], "POST /api/auth/two-factor/verify-totp 500")
        assertThat(reset.log.first { it.startsWith("\nThe check failed.") })
            .startsWith("\nThe check failed. Production couldn't check the code. Most likely it doesn't run with the new")
        assertThat(reset.log.takeLast(2)).containsExactly(
            "Setup itself finished, so keep the backup codes above and the new authenticator entry.",
            closing(reset.secret, unset),
        )
    }

    @Test
    fun `owner reset with a new secret sends nothing unless the owner types deployed`() {
        for (typed in listOf("", "not yet")) {
            site.database.jdbc.sql("""delete from "user"""").update()
            val reset = resetWithNewSecret({ _, _ -> typed })
            assertThat(reset.passed).isEqualTo(false)
            assertThat(reset.sent).isEmpty()
            assertThat(reset.log).containsExactlyElementsOf(
                redeploy + listOf(
                    "\nNot confirmed, so nothing was sent. Once production runs with the new secret, run npm run owner:check.",
                    "Setup itself finished, so keep the backup codes above and the new authenticator entry.",
                    closing(reset.secret),
                ),
            )
        }
    }

    @Test
    fun `owner reset with a new secret and a BETTER_AUTH_URL the check can't send to - no wait, and nothing sent`() {
        val reset = resetWithNewSecret({ _, _ -> throw AssertionError("no wait") }, baseUrl = "http://app.localhost:4176")
        assertThat(reset.passed).isEqualTo(false)
        assertThat(reset.sent).isEmpty()
        assertThat(reset.log).containsExactly(
            "\nThe live check didn't run. This check would look app.localhost up in DNS and send the password there over http," +
                " so nothing was sent. Sign in at http://app.localhost:4176/sign-in in a browser instead.",
            "Setup itself finished, so keep the backup codes above and the new authenticator entry.",
            closing(reset.secret),
        )
    }

    @Test
    fun `owner reset with a new secret stopped at the wait with Ctrl-C still says setup finished and shows the secret`() {
        val reset = resetWithNewSecret({ _, _ -> throw Stopped() })
        assertThat(reset.passed).isInstanceOf(Stopped::class.java)
        assertThat(reset.log).containsExactlyElementsOf(
            redeploy + listOf("Setup itself finished, so keep the backup codes above and the new authenticator entry.", closing(reset.secret)),
        )
    }

    @Test
    fun `owner reset with a new secret that stops before the backup codes shows the secret and says to run owner create`() {
        for ((oldInShell, old) in listOf(false to "", true to unset)) {
            site.database.jdbc.sql("""delete from "user"""").update()
            val wrongCodes = object : OwnerAnswers(NEW_PASSWORD, site.clock) {
                override fun answer(question: String, hidden: Boolean): String = if ("code" in question) "000000" else super.answer(question, hidden)
            }
            val reset = resetWithNewSecret({ _, _ -> throw AssertionError("no wait") }, owner = wrongCodes, oldInShell = oldInShell)
            assertThat(reset.passed.toString()).containsIgnoringCase("Invalid code")
            assertThat(reset.all.takeLast(4)).containsExactly(
                "ask: Enter the 6-digit code from the app: ",
                "ask: That code is wrong; try again: ",
                "ask: That code is wrong; try again: ",
                "\nSetup didn't finish. The new BETTER_AUTH_SECRET:\n\n${reset.secret}\n\nSave it in your password manager and as" +
                    " Vercel's BETTER_AUTH_SECRET (Production), if you haven't yet. Once Vercel's redeploy with it is Ready, run" +
                    " npm run owner:create to finish, and paste it when it asks.$old",
            )
        }
    }

    @Test
    fun `owner reset with a new secret on a database production doesn't use - says how to put Vercel's secret back`() {
        for ((oldInShell, old) in listOf(false to "", true to unset)) {
            site.database.jdbc.sql("""delete from "user"""").update()
            val other = TestDatabase.fresh()
            try {
                val reset = resetWithNewSecret({ live, secret -> live.redeploy(secret = secret); "deployed" }, on = other, oldInShell = oldInShell)
                assertThat(reset.passed).isEqualTo(false)
                assertThat(reset.log.first { it.startsWith("\nThe check failed.") }).startsWith("\nThe check failed. Production refused the password for owner@example.com,")
                assertThat(reset.log.takeLast(2)).containsExactly(
                    "Setup itself finished on this terminal's database. If it is the right one, keep the backup codes above and the" +
                        " new authenticator entry. If it is the wrong one, delete them: they are for that database.",
                    "\nThe new BETTER_AUTH_SECRET is for this terminal's database:\n\n${reset.secret}\n\nIf that database is the right" +
                        " one, save the secret in your password manager and as Vercel's BETTER_AUTH_SECRET (Production), if you haven't" +
                        " yet; the next owner script asks for it.$old If it is the wrong one, production now runs with a secret its" +
                        " database can't use: put Vercel's earlier BETTER_AUTH_SECRET back and redeploy if you have it and it never" +
                        " leaked, or else run npm run owner:reset against the right database and answer yes.",
                )
            } finally {
                other.close()
            }
        }
    }

    @Test
    fun `owner create on a database production doesn't use - says to delete this run's codes and entry if it is the wrong one`() {
        val other = TestDatabase.fresh()
        try {
            val elsewhere = site.production(on = other)
            val elsewhereConfig = site.config(elsewhere.baseUrl)
            val prompts = OwnerAnswers(OWNER_PASSWORD, site.clock)
            val setup = site.setup(prompts)
            val password = setup.createOwnerIfMissing(OWNER_EMAIL)
            assertThat(setup.finishSetup(elsewhereConfig, password, site.live(RecordingSender(site.clock)))).isFalse()
            assertThat(prompts.log.first { it.startsWith("\nThe check failed.") }).startsWith("\nThe check failed. Production refused the password for owner@example.com,")
            assertThat(prompts.log.last()).isEqualTo(
                "Setup itself finished on this terminal's database. If it is the right one, keep the backup codes above and the" +
                    " new authenticator entry. If it is the wrong one, delete them: they are for that database.",
            )
            assertThat(site.setup(OwnerAnswers(OWNER_PASSWORD, site.clock)).checkOwner(elsewhereConfig, site.live(RecordingSender(site.clock)))).isFalse()
        } finally {
            other.close()
        }
    }

    @Test
    fun `owner check signs in with the password and the TOTP secret this terminal reads, after the last step it accepted`() {
        startWith(NEW_PASSWORD)
        val prompts = OwnerAnswers(NEW_PASSWORD, site.clock)
        val sender = RecordingSender(site.clock)
        assertThat(site.setup(prompts).checkOwner(config, site.live(sender))).isTrue()
        assertThat(prompts.log[0]).isEqualTo("hidden: Password for owner@example.com: ")
        assertThat(sender.sent).isEqualTo(SIGNED_IN)
        // Right after, the step it used is the last one accepted, so the next check waits.
        val again = OwnerAnswers(NEW_PASSWORD, site.clock)
        assertThat(site.setup(again).checkOwner(config, site.live(RecordingSender(site.clock)))).isTrue()
        assertThat(again.log).contains(LiveCheck.WAITING)
    }

    @Test
    fun `a sign-in elsewhere while owner check runs - its code isn't sent again, and the check waits for the next`() {
        startWith(NEW_PASSWORD)
        // The phone signs in at production's step just as the check's own sign-in goes out.
        val phone = RecordingSender(site.clock) { path, _ ->
            if (path == "/api/auth/sign-in/email") site.database.jdbc.sql("""update "twoFactor" set "lastAcceptedStep" = ?""").param(site.clock.millis() / 30_000).update()
            null
        }
        val prompts = OwnerAnswers(NEW_PASSWORD, site.clock)
        assertThat(site.setup(prompts).checkOwner(config, site.live(phone))).isTrue()
        assertThat(prompts.log).contains(LiveCheck.WAITING)
        assertThat(phone.sent).isEqualTo(SIGNED_IN)
    }

    @Test
    fun `a sign-in elsewhere after owner create's setup - the check reads the step production has now, not the setup's`() {
        val phone = RecordingSender(site.clock) { path, _ ->
            if (path == "/api/auth/sign-in/email") site.database.jdbc.sql("""update "twoFactor" set "lastAcceptedStep" = "lastAcceptedStep" + 1""").update()
            null
        }
        val prompts = OwnerAnswers(OWNER_PASSWORD, site.clock)
        val setup = site.setup(prompts)
        val password = setup.createOwnerIfMissing(OWNER_EMAIL)
        assertThat(setup.finishSetup(config, password, site.live(phone))).isTrue()
        // Two steps ahead now, so the longer wait.
        assertThat(prompts.log).anyMatch { it.startsWith("Waiting for the next code (up to ") && it != LiveCheck.WAITING }
        assertThat(phone.sent).isEqualTo(SIGNED_IN)
    }

    @Test
    fun `the live check sends nothing to a host the owner doesn't type back`() {
        startWith(NEW_PASSWORD)
        val sender = RecordingSender(site.clock)
        // Enter alone, the host without its port, and another site.
        for (typed in listOf("", "127.0.0.1", "gahiky.com")) {
            val owner = object : OwnerAnswers(NEW_PASSWORD, site.clock) {
                override fun answer(question: String, hidden: Boolean) = if (question.startsWith("Type ")) typed else super.answer(question, hidden)
            }
            assertThat(site.setup(owner).checkOwner(config, site.live(sender))).isFalse()
            assertThat(owner.log.last()).isEqualTo("\nNot confirmed, so nothing was sent. If BETTER_AUTH_URL here is wrong, fix it, then run npm run owner:check.")
        }
        assertThat(sender.sent).isEmpty()
    }

    @Test
    fun `owner check stops before production on a wrong password, or a secret that can't read the TOTP secret`() {
        startWith(NEW_PASSWORD)
        val sender = RecordingSender(site.clock)
        assertThatThrownBy { site.setup(OwnerAnswers("not the password at all", site.clock)).checkOwner(config, site.live(sender)) }
            .hasMessage("That isn't the password for owner@example.com.")
        val unread = OwnerAnswers(NEW_PASSWORD, site.clock)
        val otherSecret = site.setup(unread, newSecret())
        assertThatThrownBy { otherSecret.checkOwner(config, site.live(sender)) }.hasMessage(
            "This BETTER_AUTH_SECRET can't read the TOTP secret, so it isn't the secret used at setup. Run this again" +
                " and paste that one (your password manager's copy). If it's lost, follow Recovery in docs/owner-sign-in.md.",
        )
        // From the shell, the next run would use it again without asking.
        assertThatThrownBy { otherSecret.checkOwner(config, site.live(sender), secretFromShell = true) }.hasMessage(
            "This BETTER_AUTH_SECRET can't read the TOTP secret, so it isn't the secret used at setup. It came from this" +
                " shell: run unset BETTER_AUTH_SECRET, then run this again and paste that one (your password manager's copy)." +
                " If it's lost, follow Recovery in docs/owner-sign-in.md.",
        )
        assertThat(unread.log).isEmpty()
        // A reset that stopped before TOTP setup, and then a setup that stopped before its code.
        site.setup(ResetPrompts({ "a third long passphrase" })).resetOwner(config)
        val notSetUp = "Two-factor sign-in isn't set up for owner@example.com. Run npm run owner:create."
        assertThatThrownBy { site.setup(OwnerAnswers("a third long passphrase", site.clock)).checkOwner(config, site.live(sender)) }.hasMessage(notSetUp)
        site.setup().beginTotpEnrollment(OWNER_EMAIL, "a third long passphrase")
        assertThatThrownBy { site.setup(OwnerAnswers("a third long passphrase", site.clock)).checkOwner(config, site.live(sender)) }.hasMessage(notSetUp)
        assertThat(sender.sent).isEmpty()
    }
}
