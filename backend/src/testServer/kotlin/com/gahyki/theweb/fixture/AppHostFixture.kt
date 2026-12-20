package com.gahyki.theweb.fixture

import com.gahyki.theweb.TheWeb
import com.gahyki.theweb.cli.OwnerStore
import com.gahyki.theweb.contract.AppContract
import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.config.OidcSettings
import com.gahyki.theweb.config.Settings
import com.gahyki.theweb.crypto.Base32Text
import com.gahyki.theweb.crypto.BackupCodes
import com.gahyki.theweb.crypto.Hex
import com.gahyki.theweb.crypto.PasswordHash
import com.gahyki.theweb.crypto.RandomText
import com.gahyki.theweb.crypto.SecretBox
import com.gahyki.theweb.crypto.SigningKey
import com.gahyki.theweb.crypto.Totp
import com.gahyki.theweb.db.AccountRows
import com.gahyki.theweb.db.Db
import com.gahyki.theweb.db.Ids
import com.gahyki.theweb.db.Migrations
import com.gahyki.theweb.db.Migrator
import com.gahyki.theweb.db.Pools
import com.gahyki.theweb.gate.GateBuild
import com.gahyki.theweb.gate.GateBuilds
import com.gahyki.theweb.invites.InviteBook
import com.gahyki.theweb.json.JsonObject
import com.gahyki.theweb.json.JsonString
import com.gahyki.theweb.json.JsonWriter
import com.gahyki.theweb.json.StrictJson
import com.gahyki.theweb.json.obj
import com.gahyki.theweb.limits.Budget
import com.gahyki.theweb.limits.Budgets
import com.gahyki.theweb.registration.InviteStore
import com.gahyki.theweb.site.GithubUpstream
import com.gahyki.theweb.support.SkipTestConfigurations
import com.gahyki.theweb.support.TestDatabase
import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.ConfigurableApplicationContext
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Primary
import org.springframework.context.support.GenericApplicationContext
import org.springframework.jdbc.datasource.DataSourceTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.PosixFilePermissions
import java.security.SecureRandom
import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.util.Base64
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger
import kotlin.system.exitProcess

// The Playwright app-host group's servers (ui-tests/app-host/accounts.ts holds the same numbers), and its
// native smoke run. Test only: this source set is never in the jar, the image or the native build.
const val API_PORT = 3002
const val FIXTURE_PORT = 3003
const val APP = "http://app.localhost:4176"
const val SITE = "http://site.localhost:4176"
const val APP_BUILD_DIR = "build/ui-app-host"
const val OWNER_FILE = "test-results/app-host-owner.json"
const val OWNER_EMAIL = "owner@example.com"

/** The OpenID Connect client the fixture makes when its environment names none: its id, secret and redirect URI, as the specs read them. */
const val TEST_APP_FILE = "test-results/app-host-test-app.json"
const val TEST_APP = "test-app"

/** The test app's redirect URI: it answers 200, so the browser stays on the URL that holds the code, state and iss. */
const val CALLBACK_PATH = "/test-only/callback"
const val ROLE_PATH = "/test-only/role"

// The names a member the fixture makes registers with; the landing shows them as "Test Member", which no
// spec's exact text (an email, Member, Premium, Owner) matches.
const val MEMBER_FIRST_NAME = "Test"
const val MEMBER_LAST_NAME = "Member"

data class Account(val email: String, val password: String, val totpURI: String)

fun main(args: Array<String>) {
    try {
        when (args.firstOrNull()) {
            null -> appHost()
            "smoke" -> exitProcess(Smoke.run(args.drop(1)))
            else -> {
                System.err.println("Usage: AppHostFixtureKt [smoke -- <command that serves the app>]")
                exitProcess(2)
            }
        }
    } catch (error: FixtureError) {
        System.err.println("Error: ${error.message}")
        exitProcess(1)
    }
}

class FixtureError(message: String) : RuntimeException(message)

/** Budgets so high only the per-IP limits refuse, GitHub never reached, and the landing from the preview's build. */
@TestConfiguration(proxyBeanMethods = false)
class AppHostBeans {
    @Bean
    @Primary
    fun fixtureBudgets(): Budgets = Budgets(Budget(10_000, 10_000), Budget(10_000, 10_000), Budget(10_000, 10_000))

    // Most specs stub /api/github; switch.spec runs without stubs, so this answers 502 at once.
    @Bean
    @Primary
    fun offlineGithubUpstream(): GithubUpstream = GithubUpstream { throw IOException("No network in the app-host tests.") }

    // The gate loads a build on first use and again when it changes, so this can start before the preview builds it.
    @Bean
    @Primary
    fun fixtureGateBuilds(contract: AppContract): GateBuilds {
        val base = Path.of("").toAbsolutePath()
        return GateBuilds(
            GateBuild(base.resolve(APP_BUILD_DIR), null),
            GateBuild(base.resolve(contract.sandboxDir), contract.sandboxAssets.removePrefix("/")),
        )
    }
}

/** A fresh database on TEST_DATABASE_URL's local server, migrated through the ledger, with the fixture's own access. */
class FixtureDatabase private constructor(val database: TestDatabase) : AutoCloseable {
    val db = Db(database.jdbc, TransactionTemplate(DataSourceTransactionManager(database.dataSource)))

    override fun close() = database.close()

    companion object {
        fun fresh(): FixtureDatabase {
            val url = System.getenv("TEST_DATABASE_URL")
            if (url.isNullOrEmpty()) {
                throw FixtureError("Set TEST_DATABASE_URL to a local Postgres server; the fixture makes its own database there (README.md, Test).")
            }
            System.setProperty("theweb.repoRoot", Path.of("").toAbsolutePath().toString())
            val database = TestDatabase.fresh(applied = 0)
            try {
                Pools.connect(database.parsed, simpleQueries = true).use { Migrator(it).migrate(Migrations.bundled()) }
            } catch (error: Exception) {
                database.close()
                throw error
            }
            return FixtureDatabase(database)
        }
    }
}

/** Accounts in Better Auth's format, and TOTP codes for a step the server still takes. */
class Accounts(private val db: Db, private val box: SecretBox, private val random: RandomText = RandomText(SecureRandom())) {
    private val rows = AccountRows(db, Ids(random))
    private val hash = PasswordHash()

    fun newPassword(): String = Base64.getUrlEncoder().withoutPadding().encodeToString(ByteArray(18).also(SecureRandom()::nextBytes))

    /** The owner, with TOTP enrolled by the code for the step before the current one, which counts as used. */
    fun createOwner(email: String): Account {
        val password = newPassword()
        val secret = random.text(32)
        val key = Totp.key(secret)
        val nowMs = clearOfStepEnd()
        val now = Instant.ofEpochMilli(nowMs)
        val accepted = Totp.verify(key, Totp.code(key, Totp.step(nowMs) - 1), nowMs) ?: throw FixtureError("The enrollment code was refused.")
        db.inTransaction {
            val user = rows.insertUser(email, Role.OWNER.label, emailVerified = true, twoFactorEnabled = true, role = Role.OWNER, now = now)
            rows.insertCredentialAccount(user.id, hash.hash(password), now)
            rows.insertTwoFactor(user.id, box.encrypt(secret), box.encrypt(JsonWriter.write(BackupCodes.generate(random))), true, accepted)
        }
        return Account(email, password, Totp.uri(secret, email))
    }

    companion object {
        /** The code for the step before the current one, for the key in an otpauth:// URI. */
        fun previousCode(totpURI: String): String {
            val secret = URI(totpURI).rawQuery.split('&').first { it.startsWith("secret=") }.removePrefix("secret=")
            return Totp.code(Base32Text.decode(secret), Totp.step(clearOfStepEnd()) - 1)
        }

        /** Now, in milliseconds, but not in a step's last second, so a code sent now meets the server in the same step. */
        fun clearOfStepEnd(): Long {
            val now = System.currentTimeMillis()
            val left = Totp.PERIOD_MS - Math.floorMod(now, Totp.PERIOD_MS)
            if (left > 1_000) return now
            Thread.sleep(left + 50)
            return System.currentTimeMillis()
        }
    }
}

/** The app's register steps over HTTP, as the invitee's browser sends them. */
class Registration(private val baseUrl: String, private val origin: String) {
    private val client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).followRedirects(HttpClient.Redirect.NEVER).build()

    fun register(token: String, password: String, ip: String, firstName: String = MEMBER_FIRST_NAME, lastName: String = MEMBER_LAST_NAME): String {
        val names = obj("firstName" to firstName, "lastName" to lastName)
        val totpURI = post("/api/auth/register/start", obj("token" to token) + names, ip).text("totpURI")
        post("/api/auth/register/finish", obj("token" to token, "password" to password, "code" to Accounts.previousCode(totpURI)) + names, ip)
        return totpURI
    }

    private fun post(path: String, body: Map<String, Any?>, ip: String): JsonObject {
        val request = HttpRequest.newBuilder(URI("$baseUrl$path"))
            .timeout(Duration.ofSeconds(30))
            .header("Content-Type", "application/json")
            .header("Origin", origin)
            .header("X-Forwarded-For", ip)
            .POST(HttpRequest.BodyPublishers.ofString(JsonWriter.write(body)))
            .build()
        val response = client.send(request, HttpResponse.BodyHandlers.ofString())
        if (response.statusCode() != 200) throw FixtureError("$path answered ${response.statusCode()}.")
        return StrictJson.parse(response.body()) as JsonObject
    }

    private fun JsonObject.text(key: String): String = (this[key] as? JsonString)?.value ?: throw FixtureError("No $key in the answer.")
}

fun inviteBook(db: Db): InviteBook = InviteStore.open(db, Clock.systemUTC())

/** Writes `account` once, readable only by this user, as the specs' readOwner() reads it. */
fun writeOwnerFile(path: Path, account: Account) =
    writePrivateFile(path, JsonWriter.write(obj("email" to account.email, "password" to account.password, "totpURI" to account.totpURI)))

/** A new file readable only by this user. */
fun writePrivateFile(path: Path, text: String) {
    Files.createDirectories(path.toAbsolutePath().parent)
    Files.deleteIfExists(path)
    Files.createFile(path, PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")))
    Files.writeString(path, text)
}

/**
 * OIDC_SIGNING_KEY and OIDC_CLIENTS from `env` when either is set, as a run of the Archive through
 * TheWeb sets them; otherwise a new key and one client, the test app, whose secret goes in
 * `testAppFile` and whose redirect URI is the fixture's own callback.
 */
fun oidcSettings(env: Map<String, String>, testAppFile: Path): Map<String, String> {
    val given = OidcSettings.NAMES.mapNotNull { name -> env[name]?.let { name to it } }.toMap()
    if (given.isNotEmpty()) return given
    val secret = SigningKey.base64Url(ByteArray(32).also(SecureRandom()::nextBytes))
    val redirect = "http://127.0.0.1:$FIXTURE_PORT$CALLBACK_PATH"
    writePrivateFile(testAppFile, JsonWriter.write(obj("clientId" to TEST_APP, "secret" to secret, "redirectUri" to redirect)))
    return mapOf(
        "OIDC_SIGNING_KEY" to SigningKey.generate().pem(),
        "OIDC_CLIENTS" to JsonWriter.write(listOf(obj("id" to TEST_APP, "redirectUris" to listOf(redirect), "secretSha256" to listOf(OidcSettings.secretHash(secret))))),
    )
}

/** The real app in this JVM, with these test beans; the test configurations elsewhere on the class path stay out. */
fun startApp(settings: Settings, vararg configs: Class<*>): ConfigurableApplicationContext {
    val application = TheWeb.application(settings, *configs)
    application.addInitializers({ context: ConfigurableApplicationContext ->
        (context as GenericApplicationContext).beanFactory.registerSingleton("testConfigurationExclusion", SkipTestConfigurations())
    })
    return application.run()
}

private fun appHost() {
    val database = FixtureDatabase.fresh()
    val secret = Hex.encode(ByteArray(32).also(SecureRandom()::nextBytes))
    val box = SecretBox(secret)
    val accounts = Accounts(database.db, box)
    val owner = accounts.createOwner(OWNER_EMAIL)
    writeOwnerFile(Path.of(OWNER_FILE), owner)

    val settings = Settings.load(
        mapOf(
            "HOST" to "127.0.0.1",
            "PORT" to API_PORT.toString(),
            "BETTER_AUTH_URL" to APP,
            "BETTER_AUTH_SECRET" to secret,
            "DATABASE_URL" to database.database.url,
            "AUTH_OWNER_EMAIL" to OWNER_EMAIL,
            "APP_ORIGIN" to SITE,
            // The tests' clients and Vite's proxy (changeOrigin) send Host 127.0.0.1:<port>.
            "ALLOWED_HOSTS" to "127.0.0.1",
            // Each test sends its own X-Forwarded-For, so the per-IP limits don't share one bucket.
            "TRUST_PROXY_HOPS" to "1",
        ) + oidcSettings(System.getenv(), Path.of(TEST_APP_FILE)),
    )
    val context = startApp(settings, AppHostBeans::class.java)
    val book = inviteBook(database.db)
    val registration = Registration("http://127.0.0.1:$API_PORT", APP)
    val made = AtomicInteger()

    fun invite(role: Role): Map<String, Any?> {
        val email = "invitee-${made.incrementAndGet()}@example.com"
        val created = book.create(OWNER_EMAIL, email, role, Clock.systemUTC().instant())
        return obj("email" to email, "token" to created.token)
    }

    fun member(): Map<String, Any?> {
        val n = made.incrementAndGet()
        val email = "member-$n@example.com"
        val created = book.create(OWNER_EMAIL, email, Role.MEMBER, Clock.systemUTC().instant())
        val password = accounts.newPassword()
        val totpURI = registration.register(created.token, password, "10.255.${(n shr 8) and 255}.${n and 255}")
        return obj("email" to email, "password" to password, "totpURI" to totpURI, "firstName" to MEMBER_FIRST_NAME, "lastName" to MEMBER_LAST_NAME)
    }

    val makers = mapOf<String, () -> Map<String, Any?>>(
        "/test-only/member" to ::member,
        "/test-only/invite" to { invite(Role.MEMBER) },
        "/test-only/premium-invite" to { invite(Role.PREMIUM) },
    )
    val server = testOnlyServer(database.db, makers, FIXTURE_PORT)
    server.start()
    Runtime.getRuntime().addShutdownHook(
        Thread {
            server.stop(0)
            context.close()
            database.close()
        },
    )
    println("App-host fixture: the app on 127.0.0.1:$API_PORT, its test-only paths on 127.0.0.1:$FIXTURE_PORT.")
}

/** {"email","role"}: moves a member or premium account to the other role, as owner:role does. */
fun changeRole(db: Db, body: ByteArray): Map<String, Any?> {
    val asked = StrictJson.parse(body.toString(Charsets.UTF_8)) as? JsonObject ?: throw FixtureError("Send {\"email\",\"role\"}.")
    val email = (asked["email"] as? JsonString)?.value ?: throw FixtureError("No email.")
    val role = Role.parse((asked["role"] as? JsonString)?.value)?.takeIf { it in Role.INVITABLE } ?: throw FixtureError("The role must be member or premium.")
    val store = OwnerStore(db)
    val user = store.findUserByEmail(email) ?: throw FixtureError("No account for that email.")
    if (!store.changeRole(user.id, role, Clock.systemUTC().instant())) throw FixtureError("Only a member or premium account changes role.")
    return obj("email" to user.email, "role" to role.wire)
}

/** The fixture's own paths on 127.0.0.1:`port`, not started: the test app's callback, ROLE_PATH, and each of `makers` by its path. */
fun testOnlyServer(db: Db, makers: Map<String, () -> Map<String, Any?>>, port: Int): HttpServer {
    val server = HttpServer.create(InetSocketAddress(InetAddress.getByName("127.0.0.1"), port), 0)
    server.executor = Executors.newVirtualThreadPerTaskExecutor()
    server.createContext("/") { exchange ->
        exchange.use {
            val path = exchange.requestURI.rawPath
            if (exchange.requestMethod == "GET" && path == CALLBACK_PATH) {
                respond(exchange, 200, "text/plain; charset=utf-8", "The test app's callback.".toByteArray(Charsets.UTF_8))
                return@use
            }
            val work: (() -> Map<String, Any?>)? = when {
                exchange.requestMethod != "POST" || exchange.requestURI.rawQuery != null -> null
                path == ROLE_PATH -> {
                    val body = exchange.requestBody.readAllBytes()
                    ({ changeRole(db, body) })
                }
                else -> makers[path]
            }
            if (work == null) {
                exchange.sendResponseHeaders(404, -1)
                return@use
            }
            val body = try {
                JsonWriter.write(work()).toByteArray(Charsets.UTF_8)
            } catch (error: Exception) {
                System.err.println("$path failed. ${error.message?.lineSequence()?.firstOrNull() ?: error.javaClass.simpleName}")
                null
            }
            if (body == null) exchange.sendResponseHeaders(500, -1) else respond(exchange, 200, "application/json", body)
        }
    }
    return server
}

private fun respond(exchange: HttpExchange, status: Int, type: String, body: ByteArray) {
    exchange.responseHeaders.add("Content-Type", type)
    exchange.sendResponseHeaders(status, body.size.toLong())
    exchange.responseBody.write(body)
}
