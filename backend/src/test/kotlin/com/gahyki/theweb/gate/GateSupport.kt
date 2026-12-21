package com.gahyki.theweb.gate

import com.gahyki.theweb.contract.AppContract
import com.gahyki.theweb.contract.AppPage
import com.gahyki.theweb.support.Answer
import com.gahyki.theweb.support.Fixtures
import com.gahyki.theweb.support.MutableClock
import com.gahyki.theweb.support.TestApp
import com.gahyki.theweb.support.TestDatabase
import com.gahyki.theweb.support.TestEnv
import org.assertj.core.api.Assertions.assertThat
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Primary
import java.nio.file.Files
import java.nio.file.Path
import java.time.Duration

const val LANDING = "<!doctype html><title>Site</title><p>the site's page</p>"
const val NOTES = "notes beside the landing"
const val SECRET_FILE = "a file beside the site's build"
val GATE_CSP: String = AppContract.current.gateCsp
val SITE_CSP: String = AppContract.current.siteCsp

/** The site's page in a fresh folder, with files beside it that must never be served, and an empty folder. */
class SiteBuild private constructor(val root: Path) : AutoCloseable {
    val app: Path = root.resolve("app")
    val empty: Path = root.resolve("empty")

    override fun close() {
        root.toFile().deleteRecursively()
    }

    companion object {
        fun create(): SiteBuild {
            val build = SiteBuild(Files.createTempDirectory("site-gate-"))
            Files.createDirectories(build.app.resolve("assets"))
            Files.writeString(build.app.resolve("index.html"), LANDING)
            Files.writeString(build.app.resolve("notes.txt"), NOTES)
            Files.writeString(build.app.resolve("assets/x.js"), NOTES)
            Files.writeString(build.root.resolve("secret.txt"), SECRET_FILE)
            return build
        }
    }
}

/** Where the next test app's gate reads the site's build and which pages it has; set before TestApp.start. */
object GateSetup {
    @Volatile
    var app: Path? = null

    @Volatile
    var pages: List<AppPage>? = null

    fun <T> with(app: Path, pages: List<AppPage>? = null, start: () -> T): T {
        this.app = app
        this.pages = pages
        return start()
    }
}

@TestConfiguration(proxyBeanMethods = false)
class WithGateSetup {
    @Bean
    @Primary
    fun testGateBuild(): GateBuild = GateBuild(GateSetup.app!!)

    @Bean
    @Primary
    fun testAppContract(): AppContract {
        val current = AppContract.current
        return AppContract(current.gateCsp, current.siteCsp, current.appDir, current.landingPath, GateSetup.pages ?: current.pages)
    }
}

/** A user and a live session, written as Better Auth writes them, with any role the test asks for. */
class Accounts(private val database: TestDatabase, private val app: TestApp) {
    private val fixtures = Fixtures(database.jdbc)
    private var counter = 0

    data class Case(
        val role: String?,
        val email: String,
        val twoFactorEnabled: Boolean? = true,
        val twoFactorVerified: Boolean = true,
        val expired: Boolean = false,
    )

    /** Returns the Cookie header part for the session. */
    fun signedIn(case: Case): String {
        counter++
        // One row per email: an earlier account with this email goes first.
        database.jdbc.sql("""delete from "user" where "email" = ?""").param(case.email).update()
        val person = fixtures.person(case.email, case.role ?: "member", twoFactorEnabled = case.twoFactorEnabled)
        if (case.role == null) database.jdbc.sql("""update "user" set "role" = null where "id" = ?""").param(person.id).update()
        val now = app.bean<MutableClock>().instant()
        val token = fixtures.session(
            person.id,
            case.twoFactorVerified,
            now.minus(Duration.ofHours(1)),
            if (case.expired) Duration.ofMinutes(59) else Duration.ofDays(1),
        )
        return fixtures.sessionCookie(token, app.settings.signIn!!.cookiePrefix)
    }

    companion object {
        /** Better Auth's memory adapter let the TypeScript tests store any role; here the constraints go. */
        fun anyRole(database: TestDatabase) {
            database.jdbc.sql("""alter table "user" drop constraint "user_role_check"""").update()
            database.jdbc.sql("""alter table "user" alter column "role" drop not null""").update()
            database.jdbc.sql("""drop index "user_one_owner_idx"""").update()
        }

        fun env(database: TestDatabase, extra: Map<String, String> = emptyMap()) = TestEnv.signIn(database, extra)
    }
}

fun get(app: TestApp, path: String, vararg headers: String, method: String = "GET"): Answer =
    app.raw().request(method, path, listOf("Host: 127.0.0.1") + headers)

fun cookie(value: String) = "Cookie: $value"

fun assertGateHeaders(answer: Answer, label: String, csp: String = GATE_CSP) {
    assertThat(answer.header("content-security-policy")).`as`(label).isEqualTo(csp)
    assertThat(answer.all("content-security-policy")).`as`(label).hasSize(1)
    assertThat(answer.header("x-robots-tag")).`as`(label).isEqualTo("noindex")
    assertThat(answer.header("permissions-policy")).`as`(label).isEqualTo("camera=(), microphone=(), geolocation=()")
    assertThat(answer.header("x-content-type-options")).`as`(label).isEqualTo("nosniff")
}

fun assertToSignIn(answer: Answer, label: String) {
    assertThat(answer.status).`as`(label).isEqualTo(302)
    assertThat(answer.header("location")).`as`(label).isEqualTo("/sign-in")
    assertThat(answer.header("cache-control")).`as`(label).isEqualTo("no-store")
    assertThat(answer.text).`as`(label).isEmpty()
    assertThat(answer.header("content-length")).`as`(label).isEqualTo("0")
    assertThat(answer.header("content-type")).`as`(label).isNull()
    assertGateHeaders(answer, label)
}

fun assertNotFound(answer: Answer, label: String) {
    assertThat(answer.status).`as`(label).isEqualTo(404)
    assertThat(answer.text).`as`(label).isEqualTo("Not found.")
    assertThat(answer.header("cache-control")).`as`(label).isEqualTo("no-store")
    assertThat(answer.header("location")).`as`(label).isNull()
    assertGateHeaders(answer, label)
}
