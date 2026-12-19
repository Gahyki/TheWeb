package com.gahyki.theweb.registration

import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.crypto.PasswordHash
import com.gahyki.theweb.crypto.Totp
import com.gahyki.theweb.db.Db
import com.gahyki.theweb.db.Ids
import com.gahyki.theweb.db.toTimestamp
import com.gahyki.theweb.json.JsonArray
import com.gahyki.theweb.json.JsonObject
import com.gahyki.theweb.json.JsonString
import com.gahyki.theweb.json.JsonWriter
import com.gahyki.theweb.support.Answer
import com.gahyki.theweb.support.Fixtures
import com.gahyki.theweb.support.FreshIps
import com.gahyki.theweb.support.MutableClock
import com.gahyki.theweb.support.RecordingAuthEventSink
import com.gahyki.theweb.support.RecordingMailer
import com.gahyki.theweb.support.TestApp
import com.gahyki.theweb.support.TestClient
import com.gahyki.theweb.support.TestDatabase
import com.gahyki.theweb.support.TestEnv
import com.gahyki.theweb.support.TotpHelper.codeAt
import com.gahyki.theweb.support.WithRecordingMailer
import com.gahyki.theweb.support.WithRecordingSink
import com.gahyki.theweb.support.rateLimitKeys
import org.assertj.core.api.Assertions.assertThat
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Primary
import org.springframework.transaction.support.TransactionSynchronizationManager
import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.util.concurrent.CopyOnWriteArrayList

const val MEMBER_EMAIL = "member@example.com"
const val MEMBER_PASSWORD = "a member's long passphrase"
const val FIRST_NAME = "Ada"
const val LAST_NAME = "Lovelace"

/** The names start and finish send unless a test says otherwise. */
val NAMES: Map<String, String> = mapOf("firstName" to FIRST_NAME, "lastName" to LAST_NAME)
val STEPS = listOf("/register/check", "/register/start", "/register/finish")

/** Keeps every password hash made, so a test sees when and what was hashed. */
class RecordingPasswordHash : PasswordHash() {
    val made = CopyOnWriteArrayList<String>()

    override fun hash(password: String): String = super.hash(password).also { made.add(it) }
}

/** Invite rows a test can stand between a step's reads and writes with, as the TypeScript tests' adapter proxies did. */
class HookedInviteRows(db: Db, ids: Ids, clock: Clock) : InviteRows(db, ids, clock) {
    /** Runs once, right after the next invite read outside a transaction. */
    @Volatile
    var afterOpenRead: (() -> Unit)? = null

    /** Runs inside the next consume, before it reads, on the step's transaction. */
    @Volatile
    var inConsume: (() -> Unit)? = null

    /** Runs after each list of invite rows while set; `listEvery` keeps it for every list. */
    @Volatile
    var afterList: (() -> Unit)? = null

    @Volatile
    var listEvery = false

    /** While set, every consume finds the invite already used by another request. */
    @Volatile
    var busy = false

    override fun find(token: String): Row? {
        val found = super.find(token)
        if (!TransactionSynchronizationManager.isActualTransactionActive()) {
            afterOpenRead?.let {
                afterOpenRead = null
                it()
            }
        }
        return found
    }

    override fun consume(token: String): Row? {
        inConsume?.let {
            inConsume = null
            it()
        }
        if (busy) return null
        return super.consume(token)
    }

    override fun inviteRows(): List<Row> {
        val rows = super.inviteRows()
        afterList?.let {
            if (!listEvery) afterList = null
            it()
        }
        return rows
    }
}

@TestConfiguration(proxyBeanMethods = false)
class WithHookedInviteRows {
    @Bean
    @Primary
    fun hookedInviteRows(db: Db, ids: Ids, clock: Clock): HookedInviteRows = HookedInviteRows(db, ids, clock)
}

@TestConfiguration(proxyBeanMethods = false)
class WithRecordingPasswordHash {
    @Bean
    @Primary
    fun recordingPasswordHash(): RecordingPasswordHash = RecordingPasswordHash()
}

/** A member who registered: what they keep, and the plain TOTP secret behind the URI. */
data class Registered(val token: String, val totpURI: String, val backupCodes: List<String>, val email: String, val password: String)

/**
 * The app with sign-in on, a recording sign-in log and mailer (or `sinkConfig`'s and
 * `mailerConfig`'s), X-Forwarded-For trusted one hop, and the owner's account; requests come from
 * BETTER_AUTH_URL's origin and a fresh client IP each.
 */
class RegistrationHarness(
    val database: TestDatabase,
    vararg configs: Class<*>,
    env: Map<String, String> = emptyMap(),
    withOwner: Boolean = true,
    /** Null for the real sign-in log. */
    sinkConfig: Class<*>? = WithRecordingSink::class.java,
    mailerConfig: Class<*> = WithRecordingMailer::class.java,
) : AutoCloseable {
    val app: TestApp = TestApp.start(
        TestEnv.signIn(database, mapOf("TRUST_PROXY_HOPS" to "1") + env),
        *(listOfNotNull(sinkConfig, mailerConfig) + configs).toTypedArray(),
    )
    val clock: MutableClock = app.bean()
    val sink: RecordingAuthEventSink by lazy { app.bean() }
    val mailer: RecordingMailer by lazy { app.bean() }
    val store: InviteStore = app.bean()
    val fixtures = Fixtures(database.jdbc)
    private val ownerPerson: Fixtures.Person? = if (withOwner) fixtures.owner() else null
    val owner: Fixtures.Person get() = ownerPerson ?: error("This harness has no owner account.")
    private val client: TestClient = app.client()
    private val ips = FreshIps("198.18")

    /** A client address no earlier request in this app used. */
    fun nextIp(): String = ips.next()

    fun post(
        path: String,
        body: Any?,
        origin: String? = TestEnv.ORIGIN,
        ip: String = nextIp(),
        cookie: String? = null,
        userAgent: String? = null,
        contentType: String = "application/json",
        extra: Map<String, String> = emptyMap(),
    ): Answer {
        val headers = LinkedHashMap<String, String>()
        headers["Content-Type"] = contentType
        headers["X-Forwarded-For"] = ip
        if (origin != null) headers["Origin"] = origin
        if (cookie != null) headers["Cookie"] = cookie
        if (userAgent != null) headers["User-Agent"] = userAgent
        headers.putAll(extra)
        return client.post("/api/auth$path", body, headers)
    }

    fun check(token: Any?, origin: String? = TestEnv.ORIGIN, ip: String = nextIp(), cookie: String? = null) =
        post("/register/check", mapOf("token" to token), origin, ip, cookie)

    fun start(token: Any?, origin: String? = TestEnv.ORIGIN, ip: String = nextIp(), cookie: String? = null, names: Map<String, Any?> = NAMES) =
        post("/register/start", mapOf("token" to token) + names, origin, ip, cookie)

    fun finish(
        token: Any?,
        password: Any?,
        code: Any?,
        ip: String = nextIp(),
        cookie: String? = null,
        userAgent: String? = null,
        names: Map<String, Any?> = NAMES,
    ) = post("/register/finish", mapOf("token" to token, "password" to password, "code" to code) + names, ip = ip, cookie = cookie, userAgent = userAgent)

    fun invite(email: String = MEMBER_EMAIL, role: Role = Role.MEMBER) = store.create(TestEnv.OWNER_EMAIL, email, role, clock.instant())

    /** An open invite row written by hand in the TypeScript backend's format, e.g. one create would refuse. */
    fun plant(email: String, role: String? = "member", expiresAt: Instant = clock.instant().plus(Duration.ofDays(7))): String {
        val token = fixtures.random.id()
        val value = buildString {
            append("{\"kind\":\"invite\",\"email\":").append(JsonWriter.write(email))
            if (role != null) append(",\"role\":").append(JsonWriter.write(role))
            append(",\"createdAt\":").append(clock.millis()).append(",\"wrongCodes\":0}")
        }
        plantRow(InviteRecord.hashedIdentifier(token), value, expiresAt)
        return token
    }

    fun plantRow(identifier: String, value: String, expiresAt: Instant) {
        val now = clock.instant().toTimestamp()
        database.jdbc.sql(
            """insert into "verification" ("id", "identifier", "value", "expiresAt", "createdAt", "updatedAt") values (?, ?, ?, ?, ?, ?)""",
        ).params(fixtures.random.id(), identifier, value, expiresAt.toTimestamp(), now, now).update()
    }

    fun startSetup(token: String, names: Map<String, Any?> = NAMES): String {
        val answer = start(token, names = names)
        assertThat(answer.status).`as`(answer.text).isEqualTo(200)
        return ((answer.json() as JsonObject)["totpURI"] as JsonString).value
    }

    fun register(email: String = MEMBER_EMAIL, password: String = MEMBER_PASSWORD, role: Role = Role.MEMBER, names: Map<String, Any?> = NAMES): Registered {
        val token = invite(email, role).token
        val uri = startSetup(token, names)
        val answer = finish(token, password, code(uri), names = names)
        assertThat(answer.status).`as`(answer.text).isEqualTo(200)
        return Registered(token, uri, backupCodesOf(answer), email, password)
    }

    /** The code for the URI's key at the clock's step, or `steps` away from it. */
    fun code(uri: String, steps: Long = 0): String = codeAt(uri, Totp.step(clock.millis()) + steps)

    fun wrongCode(uri: String): String {
        val step = Totp.step(clock.millis())
        val accepted = (-1L..1L).map { codeAt(uri, step + it) }.toSet()
        return (0..999_999).asSequence().map { it.toString().padStart(6, '0') }.first { it !in accepted }
    }

    /** Rows a registration could write, apart from rate limits; ordered, so two reads compare. */
    fun stored(): String = listOf(
        """select "id", "email", "role", "name", "firstName", "lastName" from "user" order by "id"""",
        """select "id", "userId", "password" from "account" order by "id"""",
        """select "id", "userId", "secret", "backupCodes", "verified" from "twoFactor" order by "id"""",
        """select "id", "userId", "token" from "session" order by "id"""",
        """select "id", "identifier", "value", "expiresAt" from "verification" order by "id"""",
    ).joinToString("\n") { sql -> database.jdbc.sql(sql).query { rows, _ -> (1..rows.metaData.columnCount).joinToString("|") { "${rows.getObject(it)}" } }.list().joinToString(";") }

    fun rateLimitKeys(): List<String> = database.jdbc.rateLimitKeys()

    /** Every rate limit row with its count and last request, so a spent budget shows even when its row was there. */
    fun rateLimitRows(): List<String> = database.jdbc.sql("""select "key", "count", "lastRequest" from "rateLimit" order by "key"""")
        .query { r, _ -> "${r.getString(1)} ${r.getInt(2)} ${r.getLong(3)}" }.list()

    fun users(email: String): Int = database.jdbc.sql("""select count(*) from "user" where "email" = ?""").param(email).query(Int::class.java).single()

    override fun close() {
        app.close()
    }

    companion object {

        fun backupCodesOf(answer: Answer): List<String> =
            ((answer.json() as JsonObject)["backupCodes"] as JsonArray).items.map { (it as JsonString).value }

        fun field(answer: Answer, name: String): String? = ((answer.json() as? JsonObject)?.get(name) as? JsonString)?.value

        fun codeOf(answer: Answer): String = if (answer.status == 200) "200" else field(answer, "code") ?: answer.status.toString()

        /** Express's type, which Tomcat writes without the space: `application/json;charset=utf-8`. */
        fun assertApiJson(answer: Answer) {
            assertThat(answer.header("content-type")).`as`(answer.text).isNotEqualTo("application/json").startsWith("application/json").contains("charset=utf-8")
        }
    }
}
