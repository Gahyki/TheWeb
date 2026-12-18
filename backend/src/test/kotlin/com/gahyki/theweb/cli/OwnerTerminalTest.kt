package com.gahyki.theweb.cli

import com.gahyki.theweb.crypto.PasswordHash
import com.gahyki.theweb.json.JsonWriter
import com.gahyki.theweb.support.Repo
import com.gahyki.theweb.support.TestDatabase
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import java.io.InputStreamReader
import java.nio.file.Files
import java.nio.file.Path
import java.time.Clock
import java.util.concurrent.TimeUnit
import java.util.jar.JarEntry
import java.util.jar.JarOutputStream
import kotlin.io.path.absolutePathString
import kotlin.io.path.isDirectory

/** The launcher as npm runs it, over this build's classes, in a layout like backend/'s. */
object LauncherLayout {
    val root: Path by lazy {
        val root = Files.createTempDirectory("theweb-cli-launcher")
        Files.createDirectories(root.resolve("bin"))
        Files.copy(Repo.root.resolve("backend/bin/theweb"), root.resolve("bin/theweb"))
        val lib = Files.createDirectories(root.resolve("build/install/theweb/lib"))
        val entries = System.getProperty("java.class.path").split(java.io.File.pathSeparator).map(Path::of)
        for (entry in entries.filter { it.toString().endsWith(".jar") }) Files.createSymbolicLink(lib.resolve(entry.fileName), entry)
        // The main source set's classes and resources, as installDist's jar holds them.
        JarOutputStream(Files.newOutputStream(lib.resolve("theweb-main.jar"))).use { jar ->
            for (dir in entries.filter { it.isDirectory() && it.toString().endsWith("${java.io.File.separator}main") }) {
                Files.find(dir, Int.MAX_VALUE, { _, attributes -> attributes.isRegularFile }).use { paths ->
                    for (path in paths.sorted().toList()) {
                        jar.putNextEntry(JarEntry(dir.relativize(path).toString().replace(java.io.File.separatorChar, '/')))
                        Files.copy(path, jar)
                        jar.closeEntry()
                    }
                }
            }
        }
        root
    }

    val launcher: String get() = root.resolve("bin/theweb").absolutePathString()
}

/**
 * A prompt, and what to type once the screen ends with it; a function answers from what is on
 * screen. Enter follows unless `enter` is false, as for Ctrl-C.
 */
class Step(val prompt: String, val enter: Boolean = true, val answer: (String) -> String) {
    constructor(prompt: String, answer: String, enter: Boolean = true) : this(prompt, enter, { answer })
}

class TerminalRun(val code: Int, val shown: String)

/** What a terminal shows, as plain text: no escape codes, and \n for each line end. */
fun plain(raw: String): String =
    raw.replace(Regex("\u001b\\[[0-?]*[ -/]*[@-~]|\u001b\\][^\u0007]*\u0007"), "").replace("\r\n", "\n").replace("\r", "")

/**
 * Runs `theweb <command>` on a terminal (pty.py), as npm run does, with PATH, JAVA_HOME and a UTF-8
 * locale unless `env` changes them; `through` runs it in sh with that pipe or redirect. It types
 * each step's answer once the screen ends with that step's prompt. It fails if the command ends
 * before it asked every prompt.
 */
fun onTerminal(command: List<String>, steps: List<Step>, env: Map<String, String> = emptyMap(), through: String = ""): TerminalRun {
    val pty = Path.of(LauncherLayout::class.java.getResource("/pty.py")!!.toURI()).absolutePathString()
    val run = if (through.isEmpty()) listOf("sh", LauncherLayout.launcher) + command else listOf("sh", "-c", "\"$@\" $through", "sh", "sh", LauncherLayout.launcher) + command
    val settings = mapOf("PATH" to System.getenv("PATH"), "JAVA_HOME" to System.getProperty("java.home"), "LANG" to "C.UTF-8") + env
    val builder = ProcessBuilder(listOf("python3", "-I", pty) + run)
    builder.environment()["PTY_ENV"] = JsonWriter.write(settings.filterValues { it.isNotEmpty() })
    builder.redirectError(ProcessBuilder.Redirect.DISCARD)
    val process = builder.start()
    val left = ArrayDeque(steps)
    val raw = StringBuilder()
    val keyboard = process.outputStream
    val reader = Thread.ofPlatform().daemon().start {
        InputStreamReader(process.inputStream, Charsets.UTF_8).use { input ->
            val buffer = CharArray(4096)
            var answeredAt = 0
            while (true) {
                val read = input.read(buffer)
                if (read < 0) break
                val shown = synchronized(raw) { raw.appendRange(buffer, 0, read); plain(raw.toString()) }
                val step = left.firstOrNull()
                if (step != null && shown.endsWith(step.prompt) && shown.length > answeredAt) {
                    answeredAt = shown.length
                    left.removeFirst()
                    // Typed as keys, after the prompt is on screen, as a person would; Enter is \r.
                    Thread.sleep(20)
                    keyboard.write("${step.answer(shown)}${if (step.enter) "\r" else ""}".toByteArray(Charsets.UTF_8))
                    keyboard.flush()
                }
            }
        }
    }
    val finished = process.waitFor(120, TimeUnit.SECONDS)
    if (!finished) process.destroyForcibly()
    reader.join(5_000)
    val shown = synchronized(raw) { plain(raw.toString()) }
    check(finished) { "It didn't finish. Screen:\n$shown" }
    check(left.isEmpty()) { "It never asked ${left.first().prompt}. Screen:\n$shown" }
    return TerminalRun(process.exitValue(), shown)
}

/** The owner scripts on a terminal, with nothing exported unless a test says so. */
class OwnerTerminalTest {
    private val databases = ArrayList<TestDatabase>()
    private val productions = ArrayList<FakeProduction>()
    private val signedIn = "Production signed in with the password and a TOTP code, then signed out again.\n"

    @BeforeEach
    fun layout() {
        LauncherLayout.root
    }

    @AfterEach
    fun stop() {
        productions.forEach(FakeProduction::close)
        databases.forEach(TestDatabase::close)
    }

    private class Site(val database: TestDatabase, val production: FakeProduction, val secret: String) {
        val url: String get() = database.url
        val host: String get() = production.host

        fun everyRow(): String = listOf("user", "account", "twoFactor", "session").joinToString("\n") { table ->
            database.jdbc.sql("""select * from "$table" order by "id"""")
                .query { rs, _ -> (1..rs.metaData.columnCount).joinToString(",") { "${rs.metaData.getColumnName(it)}=${rs.getObject(it)}" } }
                .list().joinToString(";")
        }

        fun ownerTotpAs(key: String): String? {
            val stored = database.jdbc.sql("""select f."secret" from "twoFactor" f join "user" u on u."id" = f."userId" where u."role" = 'owner'""")
                .query(String::class.java).list().firstOrNull() ?: return null
            return runCatching { com.gahyki.theweb.crypto.SecretBox(key).decrypt(stored) }.getOrNull()
        }
    }

    /** A migrated database with production on it, and the owner with TOTP unless `owner` is false. */
    private fun production(owner: Boolean = true): Site {
        val database = TestDatabase.fresh().also(databases::add)
        val secret = newSecret()
        val production = FakeProduction(database.jdbc, secret, Clock.systemUTC()).also(productions::add)
        if (owner) {
            val setup = OwnerSetup(OwnerStore(ScriptDb(com.gahyki.theweb.db.Pools.connect(database.parsed)).db), Silent, secret, Clock.systemUTC(), emptyMap())
            setup.createOwner(OWNER_EMAIL, OWNER_PASSWORD)
            val enrollment = setup.beginTotpEnrollment(OWNER_EMAIL, OWNER_PASSWORD)
            setup.finishTotpEnrollment(enrollment) { codeFor(enrollment.totpUri, System.currentTimeMillis() - 30_000) }
        }
        return Site(database, production, secret)
    }

    /** The code the app shows a step ago, which setup takes, so the live check needn't wait for the next. */
    private fun code(shown: String): String {
        val intoStep = System.currentTimeMillis() % 30_000
        if (intoStep > 28_000) Thread.sleep(30_000 - intoStep + 100)
        return codeFor(Regex("URI: (\\S+)").findAll(shown).last().groupValues[1], System.currentTimeMillis() - 30_000)
    }

    private fun sendTo(host: String) = Step("Type $host to send them there: ", host)

    private fun resetSteps(password: String) = listOf(
        Step("Type $OWNER_EMAIL to delete the account and set it up again: ", OWNER_EMAIL),
        Step("New password for $OWNER_EMAIL: ", password),
        Step("Repeat the password: ", password),
        Step("Enter the 6-digit code from the app: ", true, ::code),
    )

    /** Nothing hidden reached the screen: not the database URL or its password, nor `secret`. */
    private fun hidesAll(shown: String, url: String, secret: String? = null) {
        for (kept in listOfNotNull(url, java.net.URI(url).userInfo.substringAfter(':'), secret)) {
            assertThat(shown).describedAs("a hidden answer showed on screen").doesNotContain(kept)
        }
    }

    @Test
    fun `db migrate asks for the database URL, hidden, and migrates - piped, it says to set it`() {
        val database = TestDatabase.fresh(0).also(databases::add)
        val migrated = onTerminal(listOf("db:migrate"), listOf(Step(DATABASE_PROMPT, database.url)))
        assertThat(migrated.code).withFailMessage(migrated.shown).isZero()
        val applied = Repo.migrations.joinToString("") { "Applied ${it.name}.\n" }
        assertThat(migrated.shown).isEqualTo("$DATABASE_PROMPT\n${applied}Database is up to date.\n")
        hidesAll(migrated.shown, database.url)
        assertThat(database.jdbc.sql("""select count(*) from "schemaMigration"""").query(Int::class.java).single()).isEqualTo(Repo.migrations.size)

        val piped = ProcessBuilder("sh", LauncherLayout.launcher, "db:migrate").apply {
            environment().clear()
            environment()["PATH"] = System.getenv("PATH")
            environment()["JAVA_HOME"] = System.getProperty("java.home")
            redirectInput(ProcessBuilder.Redirect.from(java.io.File("/dev/null")))
        }.start()
        val stdout = piped.inputStream.readAllBytes().toString(Charsets.UTF_8)
        val stderr = piped.errorStream.readAllBytes().toString(Charsets.UTF_8)
        assertThat(piped.waitFor()).isEqualTo(1)
        assertThat(stderr).isEqualTo("Error: Set DATABASE_URL_UNPOOLED (or DATABASE_URL).\n")
        assertThat(stdout).isEmpty()
    }

    @Test
    fun `owner create asks each setting, the email included, then sets up an owner production signs in, with a password typed in any script`() {
        val site = production(owner = false)
        // Not ASCII, so the terminal's UTF-8 matters; NFKC folds the ligature, as Better Auth does.
        val password = "a long pässwörd ﬁ for create"
        val created = onTerminal(
            listOf("owner:create"),
            listOf(
                Step(URL_PROMPT, site.production.baseUrl),
                Step(DATABASE_PROMPT, site.url),
                Step("Owner email: ", " Owner@Example.com "),
                Step(PASTE_SECRET, site.secret),
                Step("Password for $OWNER_EMAIL: ", password),
                Step("Repeat the password: ", password),
                Step("Enter the 6-digit code from the app: ", true, ::code),
                sendTo(site.host),
            ),
        )
        assertThat(created.code).withFailMessage(created.shown).isZero()
        assertThat(created.shown).startsWith("$URL_PROMPT${site.production.baseUrl}\n$DATABASE_PROMPT\nOwner email:  Owner@Example.com \n$PASTE_SECRET\n")
        assertThat(created.shown).endsWith(signedIn)
        // On a terminal the QR code comes right after the "Add this" line, as half blocks within 80 columns.
        assertThat(created.shown).containsPattern("Add this to your authenticator app \\(setup key, time-based\\):\n(▀{29,80}\n)+  Key: [A-Z2-7]{52}\n")
        hidesAll(created.shown, site.url, site.secret)
        assertThat(created.shown).doesNotContain(password)
        assertThat(site.ownerTotpAs(site.secret)).isNotNull()
        val hash = site.database.jdbc.sql("""select "password" from "account"""").query(String::class.java).single()
        assertThat(PasswordHash().verify("a long pässwörd fi for create", hash)).isTrue()
    }

    @Test
    fun `owner create stops on a member's email typed at its prompt, and says to type the owner's`() {
        val site = production(owner = false)
        com.gahyki.theweb.support.Fixtures(site.database.jdbc, site.secret).person("member@example.com", name = "Member")
        val unchanged = site.everyRow()
        val stopped = onTerminal(
            listOf("owner:create"),
            listOf(Step(URL_PROMPT, site.production.baseUrl), Step(DATABASE_PROMPT, site.url), Step("Owner email: ", "member@example.com"), Step(PASTE_SECRET, site.secret)),
        )
        assertThat(stopped.code).isEqualTo(1)
        assertThat(stopped.shown).isEqualTo(
            "$URL_PROMPT${site.production.baseUrl}\n$DATABASE_PROMPT\nOwner email: member@example.com\n$PASTE_SECRET\n" +
                "Error: member@example.com is a member account, not the owner's. Run npm run owner:create again and type the owner's email.\n",
        )
        assertThat(site.everyRow()).isEqualTo(unchanged)
    }

    @Test
    fun `owner check, sign-out and invite read the owner from the database and show it`() {
        val site = production()
        val checked = onTerminal(
            listOf("owner:check"),
            listOf(Step(URL_PROMPT, site.production.baseUrl), Step(DATABASE_PROMPT, site.url), Step(PASTE_SECRET, site.secret), Step("Password for $OWNER_EMAIL: ", OWNER_PASSWORD), sendTo(site.host)),
        )
        assertThat(checked.code).withFailMessage(checked.shown).isZero()
        assertThat(checked.shown).startsWith("$URL_PROMPT${site.production.baseUrl}\n$DATABASE_PROMPT\nOwner: $OWNER_EMAIL\n$PASTE_SECRET\n")
        assertThat(checked.shown).endsWith(signedIn)
        hidesAll(checked.shown, site.url, site.secret)

        // A pasted secret that can't read the TOTP secret: the next run asks again, so paste the right one.
        val wrong = newSecret()
        val unread = onTerminal(listOf("owner:check"), listOf(Step(URL_PROMPT, site.production.baseUrl), Step(DATABASE_PROMPT, site.url), Step(PASTE_SECRET, wrong)))
        assertThat(unread.code).isEqualTo(1)
        assertThat(unread.shown).endsWith(
            "\nError: This BETTER_AUTH_SECRET can't read the TOTP secret, so it isn't the secret used at setup. Run this again" +
                " and paste that one (your password manager's copy). If it's lost, follow Recovery in docs/owner-sign-in.md.\n",
        )

        // Enter takes the default site; neither script sends anything to it.
        val ownerId = site.database.jdbc.sql("""select "id" from "user" where "role" = 'owner'""").query(String::class.java).single()
        com.gahyki.theweb.support.Fixtures(site.database.jdbc, site.secret).session(ownerId, createdAt = java.time.Instant.now())
        val signedOut = onTerminal(listOf("owner:sign-out"), listOf(Step(URL_PROMPT, ""), Step(DATABASE_PROMPT, site.url), Step(PASTE_SECRET, site.secret)))
        assertThat(signedOut.code).isZero()
        assertThat(signedOut.shown).isEqualTo("$URL_PROMPT\n$DATABASE_PROMPT\nOwner: $OWNER_EMAIL\n$PASTE_SECRET\nSigned $OWNER_EMAIL out of every session.\n")
        assertThat(site.database.jdbc.sql("""select count(*) from "session"""").query(Int::class.java).single()).isZero()

        val invited = onTerminal(
            listOf("owner:invite", "member@example.com", "premium"),
            listOf(Step(URL_PROMPT, ""), Step(DATABASE_PROMPT, site.url), Step(PASTE_SECRET, site.secret)),
        )
        assertThat(invited.code).withFailMessage(invited.shown).isZero()
        assertThat(invited.shown).startsWith("$URL_PROMPT\n$DATABASE_PROMPT\nOwner: $OWNER_EMAIL\n$PASTE_SECRET\nInvite for member@example.com (premium):")
        assertThat(invited.shown).containsPattern("\nInvite for member@example\\.com \\(premium\\): works until [^\n]*\n {2}https://app\\.gahyki\\.com/sign-in#invite=\\w{32}\n")
        hidesAll(invited.shown, site.url, site.secret)
    }

    @Test
    fun `owner role reads the owner from the database, shows it, and moves a member to premium and back`() {
        val site = production()
        com.gahyki.theweb.support.Fixtures(site.database.jdbc, site.secret).person("member@example.com", name = "Member")
        fun role(vararg args: String) = onTerminal(listOf("owner:role", *args), listOf(Step(URL_PROMPT, ""), Step(DATABASE_PROMPT, site.url), Step(PASTE_SECRET, site.secret)))
            .also { hidesAll(it.shown, site.url, site.secret) }
        val settings = "$URL_PROMPT\n$DATABASE_PROMPT\nOwner: $OWNER_EMAIL\n$PASTE_SECRET\n"
        fun stored() = site.database.jdbc.sql("""select "name" || ' ' || "role" from "user" where "email" = 'member@example.com'""").query(String::class.java).single()
        val premium = role("Member@Example.com", "premium")
        assertThat(premium.code).isZero()
        assertThat(premium.shown).isEqualTo(
            "${settings}member@example.com is now a premium account; it was a member account. Their sessions stay, and their next page uses the new role.\n",
        )
        assertThat(stored()).isEqualTo("Premium premium")
        val owner = role(OWNER_EMAIL, "member")
        assertThat(owner.code).isEqualTo(1)
        assertThat(owner.shown).isEqualTo("${settings}Error: That is the owner's email; the owner's role can't change.\n")
        assertThat(role("member@example.com", "member").code).isZero()
        assertThat(stored()).isEqualTo("Member member")
    }

    @Test
    fun `values exported in the shell are used without asking`() {
        val site = production()
        val env = mapOf("BETTER_AUTH_URL" to site.production.baseUrl, "BETTER_AUTH_SECRET" to site.secret, "DATABASE_URL_UNPOOLED" to site.url, "AUTH_OWNER_EMAIL" to OWNER_EMAIL)
        val checked = onTerminal(listOf("owner:check"), listOf(Step("Password for $OWNER_EMAIL: ", OWNER_PASSWORD), sendTo(site.host)), env)
        assertThat(checked.code).withFailMessage(checked.shown).isZero()
        assertThat(checked.shown).startsWith("Password for $OWNER_EMAIL: \n")
        assertThat(checked.shown).doesNotContain("Owner: ")
        val signedOut = onTerminal(listOf("owner:sign-out"), emptyList(), env)
        assertThat(signedOut.shown).isEqualTo("Signed $OWNER_EMAIL out of every session.\n")
    }

    @Test
    fun `a script asks only on a terminal - Ctrl-C at a prompt stops it, and with input or output piped or redirected it asks nothing`() {
        val stopped = onTerminal(listOf("owner:sign-out"), listOf(Step(URL_PROMPT, "\u0003", enter = false)))
        assertThat(stopped.code).isEqualTo(1)
        // The terminal echoes the key as ^C, as for any program reading a line.
        assertThat(stopped.shown).matches("(?s)\\Q$URL_PROMPT\\E(\\^C)?\nStopped\\.\n")
        val site = production()
        val env = mapOf("BETTER_AUTH_URL" to site.production.baseUrl, "BETTER_AUTH_SECRET" to site.secret, "DATABASE_URL_UNPOOLED" to site.url, "AUTH_OWNER_EMAIL" to OWNER_EMAIL)
        val unchanged = site.everyRow()
        for (through in listOf("< /dev/null", "| cat")) {
            // A pipeline's exit code is cat's.
            val failed = if (through.startsWith("|")) 0 else 1
            // The settings come from the shell alone.
            val unset = onTerminal(listOf("owner:sign-out"), emptyList(), through = through)
            assertThat(listOf(unset.code, unset.shown)).describedAs(through).containsExactly(failed, "Error: $SET_ALL\n")
            assertThat(onTerminal(listOf("owner:sign-out"), emptyList(), env, through).shown).isEqualTo("Signed $OWNER_EMAIL out of every session.\n")
            // These always ask, so they stop at once, settings or not.
            for ((script, shell) in listOf("owner:create" to emptyMap(), "owner:reset" to emptyMap(), "owner:check" to emptyMap(), "owner:reset" to env)) {
                val refused = onTerminal(listOf(script), emptyList(), shell, through)
                assertThat(listOf(refused.code, refused.shown)).describedAs("$script $through").containsExactly(failed, "Error: ${ConsoleTerminal.TERMINAL_STOP}\n")
            }
        }
        assertThat(site.everyRow()).isEqualTo(unchanged)
        assertThat(site.production.requests.get()).isZero()
    }

    @Test
    fun `Ctrl-C at the wait for the next code stops the check, and setup's closing lines still show`() {
        val site = production(owner = false)
        val password = "a long passphrase stopped at the wait"
        // The app's next code, which setup takes, so the check has to wait a step past it.
        val ahead = { shown: String -> codeFor(Regex("URI: (\\S+)").findAll(shown).last().groupValues[1], System.currentTimeMillis() + 30_000) }
        val stopped = onTerminal(
            listOf("owner:create"),
            listOf(
                Step(URL_PROMPT, site.production.baseUrl),
                Step(DATABASE_PROMPT, site.url),
                Step("Owner email: ", OWNER_EMAIL),
                Step(PASTE_SECRET, site.secret),
                Step("Password for $OWNER_EMAIL: ", password),
                Step("Repeat the password: ", password),
                Step("Enter the 6-digit code from the app: ", true, ahead),
                sendTo(site.host),
                // The end of "Waiting for the next code (up to N s).", whatever N is.
                Step(" s).\n", "\u0003", enter = false),
            ),
        )
        assertThat(stopped.code).isEqualTo(1)
        assertThat(stopped.shown).containsPattern(
            "\nWaiting for the next code \\(up to \\d+ s\\)\\.\n(\\^C)?\nSetup itself finished, so keep the backup codes above and the new" +
                " authenticator entry\\.\nStopped\\.\n$",
        )
        assertThat(site.ownerTotpAs(site.secret)).isNotNull()
        // It stopped before the code step, so production made no session.
        assertThat(site.database.jdbc.sql("""select count(*) from "session"""").query(Int::class.java).single()).isZero()
    }

    @Test
    fun `with the JDK's certificate host check turned off in the environment, the live check sends nothing`() {
        val site = production()
        val env = mapOf(
            "BETTER_AUTH_URL" to site.production.baseUrl,
            "BETTER_AUTH_SECRET" to site.secret,
            "DATABASE_URL_UNPOOLED" to site.url,
            "AUTH_OWNER_EMAIL" to OWNER_EMAIL,
            "JDK_JAVA_OPTIONS" to "-D${LiveCheck.HOSTNAME_CHECK_OFF}",
        )
        val refused = onTerminal(listOf("owner:check"), listOf(Step("Password for $OWNER_EMAIL: ", OWNER_PASSWORD)), env)
        assertThat(refused.code).isEqualTo(1)
        assertThat(refused.shown).endsWith(
            "\nThe live check didn't run. The Java setting ${LiveCheck.HOSTNAME_CHECK_OFF} turns off the check that the certificate is" +
                " for the host, so nothing was sent. Remove it from JAVA_TOOL_OPTIONS or JDK_JAVA_OPTIONS, then run npm run owner:check.\n",
        )
        assertThat(site.production.requests.get()).isZero()
    }

    @Test
    fun `under a locale that isn't UTF-8 it asks nothing and writes nothing, so a typed password can't silently change`() {
        val site = production(owner = false)
        val env = mapOf(
            "BETTER_AUTH_URL" to site.production.baseUrl,
            "BETTER_AUTH_SECRET" to site.secret,
            "DATABASE_URL_UNPOOLED" to site.url,
            "AUTH_OWNER_EMAIL" to OWNER_EMAIL,
            "LANG" to "",
            "LC_ALL" to "C",
        )
        val unchanged = site.everyRow()
        val refused = onTerminal(listOf("owner:create"), emptyList(), env)
        assertThat(refused.code).isEqualTo(1)
        assertThat(refused.shown).isEqualTo("Error: ${ConsoleTerminal.LOCALE_STOP}\n")
        assertThat(site.everyRow()).isEqualTo(unchanged)
        // The settings prompts too, before anything is typed.
        val asked = onTerminal(listOf("owner:check"), emptyList(), mapOf("LANG" to "", "LC_ALL" to "C"))
        assertThat(asked.shown).isEqualTo("Error: ${ConsoleTerminal.LOCALE_STOP}\n")
        // Output set to UTF-8 alone still reads typed input in the locale's charset.
        val outputOnly = onTerminal(listOf("owner:check"), emptyList(), mapOf("LANG" to "", "LC_ALL" to "C", "JDK_JAVA_OPTIONS" to "-Dstdout.encoding=UTF-8"))
        assertThat(outputOnly.code).isEqualTo(1)
        assertThat(outputOnly.shown).endsWith("\nError: ${ConsoleTerminal.LOCALE_STOP}\n").doesNotContain(URL_PROMPT)
    }

    @Test
    fun `owner reset, no - asks first, then for the secret hidden, keeps it, and stops with nothing changed for one that can't read the TOTP secret`() {
        val site = production()
        val unchanged = site.everyRow()
        val wrong = newSecret()
        val stopped = onTerminal(
            listOf("owner:reset"),
            listOf(Step(YES_NO, "no"), Step(PASTE_SECRET, wrong), Step(URL_PROMPT, site.production.baseUrl), Step(DATABASE_PROMPT, site.url)),
        )
        assertThat(stopped.code).isEqualTo(1)
        assertThat(stopped.shown).isEqualTo(
            "${YES_NO}no\n$PASTE_SECRET\n$URL_PROMPT${site.production.baseUrl}\n$DATABASE_PROMPT\nOwner: $OWNER_EMAIL\nError: $UNREADABLE_SECRET_STOP\n",
        )
        hidesAll(stopped.shown, site.url, wrong)
        assertThat(site.everyRow()).isEqualTo(unchanged)

        val password = "a long passphrase after no"
        val reset = onTerminal(
            listOf("owner:reset"),
            listOf(Step(YES_NO, "maybe"), Step(YES_NO, "No"), Step(PASTE_SECRET, " ${site.secret} "), Step(URL_PROMPT, site.production.baseUrl), Step(DATABASE_PROMPT, site.url)) +
                resetSteps(password) + sendTo(site.host),
        )
        assertThat(reset.code).withFailMessage(reset.shown).isZero()
        assertThat(reset.shown).startsWith("${YES_NO}maybe\n${YES_NO}No\n$PASTE_SECRET\n$URL_PROMPT${site.production.baseUrl}\n$DATABASE_PROMPT\nOwner: $OWNER_EMAIL\nSign-in record")
        assertThat(reset.shown).endsWith(signedIn)
        assertThat(reset.shown).doesNotContainPattern("(?i)new secret|With a new|This shell still has|deployed")
        hidesAll(reset.shown, site.url, site.secret)
        assertThat(site.ownerTotpAs(site.secret)).isNotNull()

        // With the secret exported, the paste says Enter keeps it, and Enter does.
        val kept = "a long passphrase after Enter"
        val enter = onTerminal(
            listOf("owner:reset"),
            listOf(Step(YES_NO, "n"), Step(PASTE_OR_KEEP_SECRET, ""), Step(DATABASE_PROMPT, site.url)) + resetSteps(kept) + sendTo(site.host),
            mapOf("BETTER_AUTH_URL" to site.production.baseUrl, "BETTER_AUTH_SECRET" to site.secret),
        )
        assertThat(enter.code).withFailMessage(enter.shown).isZero()
        assertThat(enter.shown).endsWith(signedIn)
        assertThat(site.ownerTotpAs(site.secret)).isNotNull()
    }

    @Test
    fun `owner reset, yes - the new secret shows before the delete and again as the last lines`() {
        val site = production()
        val shownSecret = { shown: String -> Regex("\\(nothing saves it; it shows again at the end\\):\n\n([0-9a-f]{64})\n").findAll(shown).last().groupValues[1] }
        val deployed = Step("Type deployed once the deployment is Ready, or press Enter to check later: ", true) { shown ->
            site.production.redeploy(secret = shownSecret(shown))
            "deployed"
        }
        val password = "a long passphrase after yes"
        val reset = onTerminal(
            listOf("owner:reset"),
            listOf(Step(YES_NO, "YES"), Step(URL_PROMPT, site.production.baseUrl), Step(DATABASE_PROMPT, site.url)) + resetSteps(password) + deployed + sendTo(site.host),
        )
        assertThat(reset.code).withFailMessage(reset.shown).isZero()
        assertThat(reset.shown).startsWith("${YES_NO}YES\n$URL_PROMPT${site.production.baseUrl}\n$DATABASE_PROMPT\nOwner: $OWNER_EMAIL\nSign-in record")
        val secret = shownSecret(reset.shown)
        assertThat(reset.shown.split(secret)).hasSize(3)
        assertThat(reset.shown).endsWith(
            "$signedIn\nThe new BETTER_AUTH_SECRET again:\n\n$secret\n\nSave it in your password manager and as Vercel's" +
                " BETTER_AUTH_SECRET (Production), if you haven't yet; the next owner script asks for it. Once you have stored it" +
                " and the backup codes, clear this terminal's scrollback.\n",
        )
        // Nothing old was exported, so no word about one.
        assertThat(reset.shown).doesNotContain("This shell still has")
        hidesAll(reset.shown, site.url, site.secret)
        assertThat(site.ownerTotpAs(secret)).isNotNull()
        assertThat(site.ownerTotpAs(site.secret)).isNull()

        // With the old secret exported, the reset says to unset it before the delete and at the end.
        val again = "another long passphrase after yes"
        val old = onTerminal(
            listOf("owner:reset"),
            listOf(Step(YES_NO, "y"), Step(DATABASE_PROMPT, site.url)) + resetSteps(again) + deployed + sendTo(site.host),
            mapOf("BETTER_AUTH_URL" to site.production.baseUrl, "BETTER_AUTH_SECRET" to secret),
        )
        assertThat(old.code).withFailMessage(old.shown).isZero()
        val unset = "This shell still has the old BETTER_AUTH_SECRET: run unset BETTER_AUTH_SECRET before the next owner script, so it asks for the new one."
        assertThat(old.shown.split(unset)).hasSize(3)
        assertThat(old.shown).endsWith("$unset Once you have stored it and the backup codes, clear this terminal's scrollback.\n")
        hidesAll(old.shown, site.url, secret)
    }

    @Test
    fun `the launcher says to build first when the build is missing, and runs the jar or the CLI with the java it finds`() {
        val layout = Files.createTempDirectory("theweb-cli-unbuilt")
        Files.createDirectories(layout.resolve("bin"))
        val launcher = layout.resolve("bin/theweb")
        Files.copy(Repo.root.resolve("backend/bin/theweb"), launcher)
        // A java that only prints what it was given.
        val fakeJava = Files.createDirectories(layout.resolve("java/bin")).resolve("java")
        Files.writeString(fakeJava, "#!/bin/sh\necho \"$*\"\n")
        fakeJava.toFile().setExecutable(true)
        fun launch(vararg args: String, env: Map<String, String> = mapOf("JAVA_HOME" to layout.resolve("java").toString())): Pair<Int, String> {
            val process = ProcessBuilder(listOf("sh", launcher.toString(), *args)).apply {
                environment().clear()
                environment()["PATH"] = System.getenv("PATH")
                environment().putAll(env)
                redirectErrorStream(true)
                redirectInput(ProcessBuilder.Redirect.from(java.io.File("/dev/null")))
            }.start()
            val output = process.inputStream.readAllBytes().toString(Charsets.UTF_8)
            return process.waitFor() to output
        }
        for (command in listOf("serve", "health", "owner:check")) {
            assertThat(launch(command)).isEqualTo(1 to "Run npm run build:api first.\n")
        }
        Files.createDirectories(layout.resolve("build/libs"))
        Files.writeString(layout.resolve("build/libs/theweb.jar"), "")
        Files.createDirectories(layout.resolve("build/install/theweb/lib"))
        val root = layout.toRealPath().toString()
        assertThat(launch("serve")).isEqualTo(0 to "-jar $root/build/libs/theweb.jar serve\n")
        assertThat(launch("health")).isEqualTo(0 to "-jar $root/build/libs/theweb.jar health\n")
        assertThat(launch("owner:invite", "a b@example.com", "premium")).isEqualTo(
            0 to "-cp $root/build/install/theweb/lib/* com.gahyki.theweb.cli.CliKt owner:invite a b@example.com premium\n",
        )
        // With no JAVA_HOME and no java on PATH, it says what to install.
        val tools = Files.createDirectories(layout.resolve("tools"))
        Files.createSymbolicLink(tools.resolve("dirname"), Path.of(ProcessBuilder("sh", "-c", "command -v dirname").start().inputStream.readAllBytes().toString(Charsets.UTF_8).trim()))
        assertThat(launch("owner:check", env = mapOf("PATH" to tools.toString()))).isEqualTo(1 to "Install Java 25 (for example with mise) or set JAVA_HOME.\n")
    }
}
