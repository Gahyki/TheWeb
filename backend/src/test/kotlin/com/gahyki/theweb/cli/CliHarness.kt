package com.gahyki.theweb.cli

import com.gahyki.theweb.config.DatabaseUrl
import com.gahyki.theweb.crypto.Base32Text
import com.gahyki.theweb.crypto.SecretBox
import com.gahyki.theweb.crypto.Totp
import com.gahyki.theweb.db.Pools
import com.gahyki.theweb.support.Fixtures
import com.gahyki.theweb.support.MutableClock
import com.gahyki.theweb.support.TestDatabase
import java.net.URI
import java.security.SecureRandom
import java.sql.Connection
import java.time.Duration
import java.time.ZoneOffset
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.util.concurrent.CopyOnWriteArrayList

const val OWNER_EMAIL = "owner@example.com"
const val OWNER_PASSWORD = "correct horse battery staple"
const val NEW_PASSWORD = "a different long passphrase"
const val ORIGIN = "http://localhost:5173"
const val MEMBER_PASSWORD = "a member's long passphrase"
val MEMBERS = listOf("member@example.com", "another.member@example.com")

fun newSecret(): String = makeSecret(SecureRandom())

/** A TOTP code for the otpauth URI's key at `millis`. */
fun codeFor(uri: String, millis: Long): String {
    val key = Base32Text.decode(URI(uri).rawQuery.split('&').first { it.startsWith("secret=") }.removePrefix("secret="))
    return Totp.code(key, Totp.step(millis))
}

/** The last otpauth URI in what was said. */
fun lastUri(log: List<String>): String = Regex("URI: (\\S+)").findAll(log.joinToString("\n")).last().groupValues[1]

/**
 * Prompts that type `answers` in order, on a terminal unless `interactive` is false. `log` keeps what
 * was said and asked; a question past the last answer fails the test.
 */
open class Typed(answers: List<String> = emptyList(), override val interactive: Boolean = true) : Prompts {
    val log = CopyOnWriteArrayList<String>()
    private val left = ArrayDeque(answers)

    override fun say(text: String) {
        log.add(text)
    }

    override fun ask(question: String, hidden: Boolean): String {
        log.add("${if (hidden) "hidden" else "ask"}: $question")
        return answer(question, hidden)
    }

    open fun answer(question: String, hidden: Boolean): String = left.removeFirstOrNull() ?: throw AssertionError("asked $question with no answer left")

    override fun askNewPassword(label: String): String = throw AssertionError("asked $label")

    override fun showQr(uri: String) {
        log.add("QR: $uri")
    }
}

/**
 * Prompts that answer like the owner: `password`, a code for the key shown at the clock's time, or
 * what a "Type ..." question asks for (the host, the email, deployed).
 */
open class OwnerAnswers(private val password: String, private val clock: MutableClock) : Typed() {
    override fun answer(question: String, hidden: Boolean): String {
        Regex("^Type (\\S+) (?:to send them there|to delete the account|once )").find(question)?.let { return it.groupValues[1] }
        if ("code" in question) return codeFor(lastUri(log), clock.millis())
        return password
    }

    override fun askNewPassword(label: String): String {
        log.add("new: $label")
        return password
    }
}

/** Answers for resetOwner: `newPassword` for the new one, `answer` for the confirmation. */
class ResetPrompts(private val newPassword: () -> String, private val answer: (String) -> String = { OWNER_EMAIL }) : Prompts {
    val said = CopyOnWriteArrayList<String>()
    val asked = CopyOnWriteArrayList<String>()
    override val interactive = true

    override fun say(text: String) {
        said.add(text)
    }

    override fun ask(question: String, hidden: Boolean): String {
        asked.add(question)
        return answer(question)
    }

    override fun askNewPassword(label: String): String = newPassword()
}

/** Prompts that fail the test if a refused run asks or says anything. */
object Silent : Prompts {
    override val interactive = true

    override fun say(text: String): Unit = throw AssertionError("said $text")

    override fun ask(question: String, hidden: Boolean): String = throw AssertionError("asked $question")

    override fun askNewPassword(label: String): String = throw AssertionError("asked $label")
}

/**
 * Sends through the JDK client and records each request as "METHOD path status". `answer` can
 * stand in for the site; the Date header is the test clock's, or gone with `noDate`.
 */
class RecordingSender(
    private val clock: MutableClock?,
    private val noDate: Boolean = false,
    private val answer: (String, Int) -> Incoming? = { _, _ -> null },
) : Sender {
    val sent = CopyOnWriteArrayList<String>()
    private val real = JdkSender()
    private val seen = HashMap<String, Int>()

    override fun send(request: Outgoing, wait: Duration): Incoming {
        val path = request.uri.rawPath
        val nth = synchronized(seen) { seen.merge(path, 1, Int::plus)!! }
        val canned = answer(path, nth)
        if (canned != null) {
            sent.add("${request.method} $path ${canned.status}")
            return canned
        }
        val response = real.send(request, wait)
        val headers = response.headers.filterKeys { it != "date" }.toMutableMap()
        if (!noDate && clock != null) headers["date"] = listOf(httpDate(clock.millis()))
        if (!noDate && clock == null) response.header("date")?.let { headers["date"] = listOf(it) }
        sent.add("${request.method} $path ${response.status}")
        return Incoming(response.status, headers, response.body)
    }

    companion object {
        fun httpDate(millis: Long): String =
            DateTimeFormatter.RFC_1123_DATE_TIME.format(ZonedDateTime.ofInstant(java.time.Instant.ofEpochMilli(millis), ZoneOffset.UTC))

        /** An answer at the `nth` request to `path`, else none. */
        fun atNth(path: String, nth: Int, response: () -> Incoming): (String, Int) -> Incoming? =
            { requested, seen -> if (requested == path && seen == nth) response() else null }

        fun json(status: Int, body: String, vararg headers: Pair<String, String>) =
            Incoming(status, (headers.toList() + ("content-type" to "application/json")).associate { it.first to listOf(it.second) }, body)

        fun empty(status: Int, vararg headers: Pair<String, String>) = Incoming(status, headers.associate { it.first to listOf(it.second) }, "")
    }
}

val SIGNED_IN = listOf(
    "POST /api/auth/sign-in/email 200",
    "POST /api/auth/two-factor/verify-totp 200",
    "GET /api/me 200",
    "GET / 200",
    "GET /assets/index-a1B2c3.js 200",
    "POST /api/auth/sign-out 200",
    "GET /api/me 401",
)

/** A test database with a script's view of it: settings, store and setup, on a clock the test moves. */
class CliSite(val database: TestDatabase = TestDatabase.fresh(), val clock: MutableClock = MutableClock()) : AutoCloseable {
    val secret = newSecret()
    val fixtures = Fixtures(database.jdbc, secret)
    val connections = CopyOnWriteArrayList<Connection>()
    val env: Map<String, String> = mapOf(
        "BETTER_AUTH_URL" to ORIGIN,
        "BETTER_AUTH_SECRET" to secret,
        "DATABASE_URL" to database.url,
        "AUTH_OWNER_EMAIL" to OWNER_EMAIL,
    )
    private val productions = CopyOnWriteArrayList<FakeProduction>()

    fun connect(@Suppress("UNUSED_PARAMETER") url: DatabaseUrl): Connection = Pools.connect(database.parsed).also(connections::add)

    val scriptDb: ScriptDb by lazy { ScriptDb(connect(database.parsed)) }
    val store: OwnerStore by lazy { OwnerStore(scriptDb.db) }

    fun setup(prompts: Prompts = Silent, secret: String = this.secret, env: Map<String, String> = emptyMap()) =
        OwnerSetup(store, prompts, secret, clock, env)

    fun config(baseUrl: String = ORIGIN, ownerEmail: String = OWNER_EMAIL) =
        ScriptConfig(baseUrl, secret, database.url, database.parsed, ownerEmail)

    /** Production on this database, with this secret unless told otherwise. */
    fun production(secret: String = this.secret, on: TestDatabase = database): FakeProduction =
        FakeProduction(on.jdbc, secret, clock).also(productions::add)

    fun live(sender: Sender, env: Map<String, String> = emptyMap()) =
        LiveCheckOptions(sender = sender, now = clock::millis, sleep = { millis, notice ->
            notice()
            clock.advance(Duration.ofMillis(millis))
        }, answerWait = Duration.ofSeconds(10), env = env)

    /** The owner with a password and TOTP; returns the user id and the TOTP secret. */
    fun owner(password: String = OWNER_PASSWORD, email: String = OWNER_EMAIL): Pair<String, String> {
        val setup = setup()
        val id = setup.createOwner(email, password)
        val enrollment = setup.beginTotpEnrollment(email, password)
        setup.finishTotpEnrollment(enrollment) { codeFor(enrollment.totpUri, clock.millis()) }
        return id to enrollment.secret
    }

    /** Members as registration leaves them: password, verified TOTP, and two sessions each. */
    fun members(): List<String> = MEMBERS.map { email ->
        val person = fixtures.person(email, password = MEMBER_PASSWORD, now = clock.instant(), name = "Member")
        fixtures.session(person.id, createdAt = clock.instant())
        fixtures.session(person.id, createdAt = clock.instant())
        person.id
    }

    /** The owner's last accepted TOTP step, as owner:check reads it. */
    fun lastStep(): Long? = database.jdbc.sql("""select f."lastAcceptedStep" from "twoFactor" f join "user" u on u."id" = f."userId" where u."role" = 'owner'""")
        .query { rs, _ -> rs.getObject(1) as Long? }.list().firstOrNull()

    fun allSessions(): Int = database.jdbc.sql("""select count(*) from "session"""").query(Int::class.java).single()

    fun sessions(userId: String) = database.jdbc.sql("""select count(*) from "session" where "userId" = ?""").param(userId).query(Int::class.java).single()

    /** Every user, account, twoFactor and session row of `ids`, to compare before and after. */
    fun rowsOf(ids: List<String>): String = listOf("user", "account", "twoFactor", "session").joinToString("\n") { table ->
        val column = if (table == "user") "id" else "userId"
        database.jdbc.sql("""select * from "$table" where "$column" = any(?) order by "id"""").param(ids.toTypedArray())
            .query { rs, _ -> (1..rs.metaData.columnCount).joinToString(",") { "${rs.metaData.getColumnName(it)}=${rs.getObject(it)}" } }
            .list().joinToString(";")
    }

    /** Every row in the account tables. */
    fun everyRow(): String = listOf("user", "account", "twoFactor", "session").joinToString("\n") { table ->
        database.jdbc.sql("""select * from "$table" order by "id"""")
            .query { rs, _ -> (1..rs.metaData.columnCount).joinToString(",") { "${rs.metaData.getColumnName(it)}=${rs.getObject(it)}" } }
            .list().joinToString(";")
    }

    /** The owner's TOTP secret as `secret` reads it, or null. */
    fun ownerTotpAs(secret: String): String? {
        val stored = database.jdbc.sql("""select f."secret" from "twoFactor" f join "user" u on u."id" = f."userId" where u."role" = 'owner'""")
            .query(String::class.java).list().firstOrNull() ?: return null
        return try {
            SecretBox(secret).decrypt(stored)
        } catch (_: RuntimeException) {
            null
        }
    }

    override fun close() {
        productions.forEach(FakeProduction::close)
        connections.forEach { runCatching { it.close() } }
        database.close()
    }
}
