package com.gahyki.theweb.cli

import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.db.Db
import com.gahyki.theweb.db.Pools
import com.gahyki.theweb.invites.CreatedInvite
import com.gahyki.theweb.invites.InviteBook
import com.gahyki.theweb.invites.OpenInvite
import com.gahyki.theweb.invites.OwnerError
import com.gahyki.theweb.json.JsonObject
import com.gahyki.theweb.json.JsonString
import com.gahyki.theweb.json.StrictJson
import com.gahyki.theweb.registration.InviteStore
import com.gahyki.theweb.support.FakeInviteBook
import com.gahyki.theweb.support.Repo
import java.io.ByteArrayOutputStream
import java.io.PrintStream
import java.nio.file.Files
import java.time.Clock
import java.time.Duration
import java.time.Instant
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test

/** What a Cli run printed and returned. */
class Run(val code: Int, val said: List<String>, val stderr: String)

/** Runs the CLI in this JVM against `site`'s database, off a terminal unless `prompts` says otherwise. */
fun runCli(
    site: CliSite?,
    args: List<String>,
    env: Map<String, String>,
    prompts: Typed = Typed(interactive = false),
    books: (Db, Clock) -> InviteBook = InviteStore::open,
): Run {
    val err = ByteArrayOutputStream()
    val cli = Cli(
        env = env,
        prompts = prompts,
        clock = site?.clock ?: Clock.systemUTC(),
        connect = { url, simple -> if (site != null) Pools.connect(site.database.parsed, simpleQueries = simple).also(site.connections::add) else Pools.connect(url, simple) },
        inviteBook = books,
        live = LiveCheckOptions(sender = Sender { _, _ -> throw AssertionError("sent a request") }, env = env),
        err = PrintStream(err, true, Charsets.UTF_8),
    )
    return Run(cli.run(args), prompts.log.toList(), err.toString(Charsets.UTF_8))
}

/** An invite book that keeps what a test can check: when each invite was made, its setup and wrong codes. */
class ListingBook : InviteBook {
    val fake = FakeInviteBook()
    val created = ArrayList<Pair<CreatedInvite, Instant>>()
    var started = HashMap<String, Int>()

    override fun create(ownerEmail: String, email: String, role: Role, now: Instant): CreatedInvite {
        return fake.create(ownerEmail, email, role, now).copy(token = com.gahyki.theweb.crypto.RandomText().id()).also { created.add(it to now) }
    }

    override fun list(now: Instant): List<OpenInvite> = fake.list(now).map { invite ->
        val wrong = started[invite.email]
        invite.copy(started = wrong != null, wrongCodes = wrong ?: 0)
    }

    override fun cancel(email: String, now: Instant): Int = fake.cancel(email, now)
}

class InviteCommandTest {
    private lateinit var site: CliSite
    private lateinit var book: ListingBook
    private var made = 0
    private val factory = { _: Db, _: Clock -> book.also { made++ } }

    @BeforeEach
    fun start() {
        site = CliSite()
        book = ListingBook()
        site.setup().createOwner(OWNER_EMAIL, OWNER_PASSWORD)
        site.fixtures.person("taken@example.com", now = site.clock.instant(), name = "Member")
    }

    @AfterEach
    fun stop() = site.close()

    private fun run(vararg args: String, env: Map<String, String> = site.env) = runCli(site, listOf("owner:invite", *args), env, books = factory)

    private val usage = InviteCommand.USAGE.split("\n")

    @Test
    fun `anything but an email with no role, member or premium, list or cancel email prints the usage, exits 1 and reads no setting`() {
        for (args in listOf(emptyList(), listOf("list", "extra"), listOf("cancel"), listOf("cancel", "m@example.com", "extra"), listOf("m@example.com", "extra"),
            listOf("m@example.com", "owner"), listOf("m@example.com", "Premium"), listOf("m@example.com", "premium", "extra"))) {
            val shaped = runCli(null, listOf("owner:invite") + args, emptyMap(), books = factory)
            assertThat(shaped.code).describedAs(args.joinToString(" ")).isEqualTo(1)
            assertThat(shaped.said).containsExactly(InviteCommand.USAGE)
            assertThat(shaped.stderr).isEmpty()
        }
        assertThat(made).isZero()
        assertThat(book.created).isEmpty()
        // A good shape reads the settings next.
        val list = runCli(null, listOf("owner:invite", "list"), emptyMap(), books = factory)
        assertThat(list.code).isEqualTo(1)
        assertThat(list.stderr).isEqualTo("Error: $SET_ALL\n")
        assertThat(usage).hasSize(4)
    }

    @Test
    fun `an email that can't name an account is refused before any setting is read`() {
        // U+212A, the Kelvin sign, lowercases to k: checked before lowercasing, it is refused.
        for (email in listOf("not-an-email", "josé@example.com", "a\u001b[2Kb@example.com", "\u212Aim@example.com")) {
            val refused = runCli(null, listOf("owner:invite", email), emptyMap(), books = factory)
            assertThat(refused.code).isEqualTo(1)
            assertThat(refused.stderr).isEqualTo("Error: That is not an email address.\n")
            assertThat(runCli(null, listOf("owner:invite", "cancel", email), emptyMap(), books = factory).stderr).isEqualTo("Error: That is not an email address.\n")
        }
        assertThat(made).isZero()
    }

    @Test
    fun `an invite prints the link once, with when it ends and who it is for`() {
        val run = run(" Member@Example.com ")
        assertThat(run.code).isZero()
        val token = book.created.single().first.token
        assertThat(run.said).containsExactly(
            "Invite for member@example.com (member): works until 2026-12-20T00:00:30Z (7 days), once.",
            "  $ORIGIN/sign-in#invite=$token",
            "Send it yourself; anyone with the link can register as member@example.com.",
        )
        assertThat(run.said.joinToString("\n").split(token)).hasSize(2)
        assertThat(book.created.single().first.email).isEqualTo("member@example.com")
    }

    @Test
    fun `premium makes a premium invite, member the same as none, and a second invite says the first no longer works`() {
        assertThat(run("premium@example.com", "premium").said[0]).isEqualTo("Invite for premium@example.com (premium): works until 2026-12-20T00:00:30Z (7 days), once.")
        assertThat(run("plain@example.com", "member").said[0]).isEqualTo("Invite for plain@example.com (member): works until 2026-12-20T00:00:30Z (7 days), once.")
        assertThat(book.created.map { it.first.role }).containsExactly(Role.PREMIUM, Role.MEMBER)
        val again = run("plain@example.com")
        assertThat(again.code).isZero()
        assertThat(again.said.last()).isEqualTo("The earlier invite for plain@example.com no longer works.")
    }

    @Test
    fun `list shows each open invite with its role, oldest first, and no token`() {
        run("member@example.com", "premium")
        site.clock.advance(Duration.ofMillis(1))
        run("started@example.com")
        book.started["started@example.com"] = 2
        val list = run("list")
        assertThat(list.code).isZero()
        assertThat(list.said).containsExactly(
            "member@example.com (premium): created 2026-12-13T00:00:30Z, expires 2026-12-20T00:00:30Z, setup started no, wrong codes 0/5",
            "started@example.com (member): created 2026-12-13T00:00:30Z, expires 2026-12-20T00:00:30Z, setup started yes, wrong codes 2/5",
        )
        assertThat(list.said.joinToString("\n")).doesNotContainPattern("[A-Za-z0-9]{32}")
        site.clock.advance(Duration.ofDays(8))
        assertThat(run("list").said).containsExactly("No open invites.")
    }

    @Test
    fun `cancel ends the email's invite, and one with none exits 1`() {
        run("cancel.me@example.com")
        val cancelled = run("cancel", " Cancel.Me@example.com ")
        assertThat(cancelled.code).isZero()
        assertThat(cancelled.said).containsExactly("Cancelled the invite for cancel.me@example.com.")
        val none = run("cancel", "Cancel.Me@example.com")
        assertThat(none.code).isEqualTo(1)
        assertThat(none.said).containsExactly("No open invite for cancel.me@example.com.")
    }

    @Test
    fun `the book's refusals print as errors and exit 1`() {
        val owner = run(OWNER_EMAIL.uppercase())
        assertThat(owner.code).isEqualTo(1)
        assertThat(owner.stderr).isEqualTo("Error: That is the owner's email; the owner can't be invited.\n")
        assertThat(book.created).isEmpty()
    }

    @Test
    fun `it needs the owner account, as the other owner scripts do`() {
        site.database.jdbc.sql("""delete from "user" where "role" = 'owner'""").update()
        val none = run("member@example.com")
        assertThat(none.stderr).isEqualTo("Error: No account for $OWNER_EMAIL. Run npm run owner:create.\n")
        val member = run("member@example.com", env = site.env + ("AUTH_OWNER_EMAIL" to "taken@example.com"))
        assertThat(member.stderr).isEqualTo(
            "Error: taken@example.com is a member account, not the owner's. Run unset AUTH_OWNER_EMAIL, so the script reads the owner's email from the database.\n",
        )
        assertThat(book.created).isEmpty()
        site.setup().createOwner(OWNER_EMAIL, OWNER_PASSWORD)
        assertThat(run("member@example.com").said[0]).startsWith("Invite for member@example.com (member): works until ")
    }
}

class RoleCommandTest {
    private lateinit var site: CliSite
    private val member = "member@example.com"

    @BeforeEach
    fun start() {
        site = CliSite()
        site.setup().createOwner(OWNER_EMAIL, OWNER_PASSWORD)
        site.fixtures.person(member, now = site.clock.instant(), name = "Member")
    }

    @AfterEach
    fun stop() = site.close()

    private fun run(vararg args: String, ownerEmail: String = OWNER_EMAIL) = runCli(site, listOf("owner:role", *args), site.env + ("AUTH_OWNER_EMAIL" to ownerEmail))

    private fun accounts() = site.database.jdbc.sql("""select "email" || ' ' || "name" || ' ' || "role" from "user" order by "email"""").query(String::class.java).list()

    @Test
    fun `premium makes a member premium, member makes them a member again, and the name follows`() {
        val premium = run(" ${member.uppercase()} ", "premium")
        assertThat(premium.code).isZero()
        assertThat(premium.said).containsExactly(
            "$member is now a premium account; it was a member account. Their sessions stay, and their next page uses the new role.",
        )
        assertThat(accounts()).containsExactly("$member Premium premium", "$OWNER_EMAIL Owner owner")
        assertThat(run(member, "premium").said).containsExactly("$member is already a premium account.")
        assertThat(run(member, "member").said).containsExactly(
            "$member is now a member account; it was a premium account. Their sessions stay, and their next page uses the new role.",
        )
        assertThat(accounts()).containsExactly("$member Member member", "$OWNER_EMAIL Owner owner")
    }

    @Test
    fun `the owner's email, an email with no account and a wrong shape change nothing`() {
        val unchanged = accounts()
        for (role in listOf("premium", "member")) {
            assertThat(run(OWNER_EMAIL.uppercase(), role).stderr).isEqualTo("Error: That is the owner's email; the owner's role can't change.\n")
        }
        assertThat(run("nobody@example.com", "premium").stderr).isEqualTo("Error: No account for nobody@example.com.\n")
        for (args in listOf(emptyList(), listOf(member), listOf(member, "owner"), listOf(member, "Premium"), listOf(member, "admin"), listOf(member, "premium", "extra"), listOf("premium", member))) {
            val shaped = runCli(null, listOf("owner:role") + args, emptyMap())
            assertThat(listOf(shaped.code, shaped.said, shaped.stderr)).describedAs(args.joinToString(" ")).containsExactly(1, listOf(RoleCommand.USAGE), "")
        }
        // A good shape reads the settings next.
        assertThat(runCli(null, listOf("owner:role", member, "premium"), emptyMap()).stderr).isEqualTo("Error: $SET_ALL\n")
        assertThat(runCli(null, listOf("owner:role", "not-an-email", "premium"), emptyMap()).stderr).isEqualTo("Error: That is not an email address.\n")
        assertThat(accounts()).isEqualTo(unchanged)
    }

    @Test
    fun `it needs the owner account, as the other owner scripts do`() {
        val unchanged = accounts()
        assertThat(run(member, "premium", ownerEmail = "someone@example.com").stderr).isEqualTo(
            "Error: The owner account is for $OWNER_EMAIL; run unset AUTH_OWNER_EMAIL, so the script reads it from the database, or change the owner's email.\n",
        )
        assertThat(run(OWNER_EMAIL, "premium", ownerEmail = member).stderr).isEqualTo(
            "Error: $member is a member account, not the owner's. Run unset AUTH_OWNER_EMAIL, so the script reads the owner's email from the database.\n",
        )
        assertThat(accounts()).isEqualTo(unchanged)
        site.database.jdbc.sql("""delete from "user" where "role" = 'owner'""").update()
        assertThat(run(member, "premium").stderr).isEqualTo("Error: No account for $OWNER_EMAIL. Run npm run owner:create.\n")
        assertThat(accounts()).containsExactly("$member Member member")
    }

    @Test
    fun `an account that becomes the owner's after the script reads it is left as it is`() {
        val store = object : OwnerStore(site.scriptDb.db) {
            override fun findUserByEmail(email: String): UserRow? {
                val found = super.findUserByEmail(email)
                if (email == member) {
                    site.database.jdbc.sql("""update "user" set "role" = 'member' where "email" = ?""").param(OWNER_EMAIL).update()
                    site.database.jdbc.sql("""update "user" set "role" = 'owner' where "email" = ?""").param(member).update()
                }
                return found
            }
        }
        val setup = OwnerSetup(store, Silent, site.secret, site.clock, emptyMap())
        assertThatThrownBy { RoleCommand.run(RoleArgs(member, Role.PREMIUM), setup, store, OWNER_EMAIL, site.clock.instant()) {} }
            .isInstanceOf(OwnerError::class.java).hasMessage("$member's account changed while this ran; nothing changed. Run the command again.")
        assertThat(accounts()).containsExactly("$member Member owner", "$OWNER_EMAIL Owner member")
    }

    @Test
    fun `an account with the owner role at another email is never changed`() {
        // Postgres's one-owner index stops this; the script doesn't count on it.
        site.database.jdbc.sql("drop index \"user_one_owner_idx\"").update()
        site.fixtures.person("other.owner@example.com", Role.OWNER.wire, now = site.clock.instant(), name = "Owner")
        val unchanged = accounts()
        assertThat(run("other.owner@example.com", "premium").stderr).isEqualTo(
            "Error: other.owner@example.com isn't a member or premium account; only those change role.\n",
        )
        assertThat(accounts()).isEqualTo(unchanged)
    }
}

/** db:migrate, owner:sign-out and the command line itself. */
class CliCommandsTest {
    @Test
    fun `db migrate needs a URL off a terminal, and the other commands refuse extra arguments or unknown names`() {
        val missing = runCli(null, listOf("db:migrate"), emptyMap())
        assertThat(listOf(missing.code, missing.said, missing.stderr)).containsExactly(1, emptyList<String>(), "Error: Set DATABASE_URL_UNPOOLED (or DATABASE_URL).\n")
        val extra = runCli(null, listOf("owner:sign-out", "now"), emptyMap())
        assertThat(listOf(extra.code, extra.stderr)).containsExactly(1, "Usage: npm run owner:sign-out\n")
        val unknown = runCli(null, listOf("owner:delete"), emptyMap())
        assertThat(unknown.code).isEqualTo(2)
        assertThat(unknown.stderr).isEqualTo(
            "Usage: theweb <serve|health|db:migrate|settings:check|owner:create|owner:reset|owner:check|owner:sign-out|owner:invite|owner:role|oidc:key|oidc:client> [arguments]\n",
        )
    }

    @Test
    fun `each command has its npm script, which runs it through backend bin theweb`() {
        val scripts = (StrictJson.parse(Files.readString(Repo.root.resolve("package.json"))) as JsonObject)["scripts"] as JsonObject
        for (command in Cli.COMMANDS) {
            assertThat(scripts[command]).describedAs(command).isEqualTo(JsonString("sh backend/bin/theweb $command"))
        }
    }

    @Test
    fun `off a terminal, the scripts that must ask stop before any setting or database, and the others run on the shell's settings`() {
        val site = CliSite()
        try {
            site.owner()
            val opened = site.connections.size
            for (command in listOf("owner:create", "owner:reset", "owner:check")) {
                for (env in listOf(emptyMap(), site.env)) {
                    val refused = runCli(site, listOf(command), env)
                    assertThat(listOf(refused.code, refused.said, refused.stderr)).describedAs(command)
                        .containsExactly(1, emptyList<String>(), "Error: ${ConsoleTerminal.TERMINAL_STOP}\n")
                }
            }
            assertThat(site.connections).hasSize(opened)
            val signedOut = runCli(site, listOf("owner:sign-out"), site.env)
            assertThat(listOf(signedOut.code, signedOut.said)).containsExactly(0, listOf("Signed $OWNER_EMAIL out of every session."))
        } finally {
            site.close()
        }
    }

    @Test
    fun `a stop prints its message alone, Ctrl-C prints Stopped, and anything else its stack, each with exit 1`() {
        fun failing(error: () -> Nothing): Run {
            val prompts = object : Typed() {
                override fun answer(question: String, hidden: Boolean): String = error()
            }
            return runCli(null, listOf("db:migrate"), emptyMap(), prompts)
        }
        val plain = failing { throw OwnerError("Not confirmed; nothing changed.") }
        assertThat(listOf(plain.code, plain.stderr)).containsExactly(1, "Error: Not confirmed; nothing changed.\n")
        val ctrlC = failing { throw Stopped() }
        assertThat(listOf(ctrlC.code, ctrlC.stderr)).containsExactly(1, "Stopped.\n")
        val bug = failing { throw IllegalStateException("a bug") }
        assertThat(bug.code).isEqualTo(1)
        assertThat(bug.stderr).matches("(?s)java\\.lang\\.IllegalStateException: a bug\n\tat .*")
    }

    @Test
    fun `db migrate applies each file in order once, says so, and shows no URL`() {
        val database = com.gahyki.theweb.support.TestDatabase.fresh(0)
        try {
            val prompts = Typed(listOf(database.url))
            val err = ByteArrayOutputStream()
            val code = Cli(emptyMap(), prompts, err = PrintStream(err, true)).run(listOf("db:migrate"))
            assertThat(code).withFailMessage(err.toString()).isZero()
            val names = com.gahyki.theweb.support.Repo.migrations.map { it.name }
            assertThat(prompts.log).containsExactlyElementsOf(listOf("hidden: $DATABASE_PROMPT") + names.map { "Applied $it." } + "Database is up to date.")
            assertThat(database.jdbc.sql("""select "name" from "schemaMigration" order by "name"""").query(String::class.java).list()).isEqualTo(names)
            val again = Typed(interactive = false)
            assertThat(Cli(mapOf("DATABASE_URL" to database.url), again).run(listOf("db:migrate"))).isZero()
            assertThat(again.log).containsExactly("Database is up to date.")
            assertThat((prompts.log + again.log).joinToString("\n")).doesNotContain(database.url).doesNotContain(java.net.URI(database.url).userInfo)
        } finally {
            database.close()
        }
    }

    @Test
    fun `on a database at 0002 or 0003 the owner scripts say to migrate and write nothing, and after db migrate they work`() {
        for (applied in listOf(2, 3)) {
            val database = com.gahyki.theweb.support.TestDatabase.fresh(applied)
            try {
                // A ledger as db:migrate would have left it.
                database.jdbc.sql(com.gahyki.theweb.db.Migrator.LEDGER).update()
                for (migration in com.gahyki.theweb.support.Repo.migrations.take(applied)) {
                    database.jdbc.sql("""insert into "schemaMigration" ("name") values (?)""").param(migration.name).update()
                }
                val site = CliSite(database)
                if (applied == 3) site.fixtures.person(OWNER_EMAIL, Role.OWNER.wire, now = site.clock.instant(), name = "Owner")
                val before = site.everyRow()
                for (args in listOf(listOf("owner:sign-out"), listOf("owner:role", "member@example.com", "premium"), listOf("owner:invite", "list"))) {
                    val refused = runCli(site, args, site.env, books = { _, _ -> throw AssertionError("reached the invite book") })
                    assertThat(refused.code).isEqualTo(1)
                    assertThat(refused.stderr).startsWith("Error: The database is missing a migration; run npm run db:migrate.\n\n")
                    if (applied == 2) assertThat(refused.stderr).contains("Database schema mismatch: missing user.role")
                    if (applied == 3) assertThat(refused.stderr).contains("Not applied yet: 0004_premium_role.sql, 0005_totp_last_step.sql, 0006_oidc.sql, 0007_user_names.sql.")
                }
                assertThat(site.everyRow()).isEqualTo(before)
                assertThat(runCli(site, listOf("db:migrate"), site.env).code).isZero()
                if (applied == 3) {
                    val signedOut = runCli(site, listOf("owner:sign-out"), site.env)
                    assertThat(signedOut.said).containsExactly("Signed $OWNER_EMAIL out of every session.")
                }
                site.close()
            } catch (error: Throwable) {
                database.close()
                throw error
            }
        }
    }

    @Test
    fun `db migrate gives up on a table another transaction holds, and leaves the database as it was`() {
        val database = com.gahyki.theweb.support.TestDatabase.fresh(4)
        try {
            database.jdbc.sql(com.gahyki.theweb.db.Migrator.LEDGER).update()
            for (migration in com.gahyki.theweb.support.Repo.migrations.take(4)) {
                database.jdbc.sql("""insert into "schemaMigration" ("name") values (?)""").param(migration.name).update()
            }
            Pools.connect(database.parsed).use { holder ->
                holder.autoCommit = false
                holder.createStatement().use { it.execute("""lock table "twoFactor" in access exclusive mode""") }
                val err = ByteArrayOutputStream()
                val code = Cli(mapOf("DATABASE_URL_UNPOOLED" to database.url), Typed(interactive = false), err = PrintStream(err, true)).run(listOf("db:migrate"))
                assertThat(code).isEqualTo(1)
                assertThat(err.toString()).contains("canceling statement due to lock timeout")
                holder.rollback()
            }
            assertThat(database.jdbc.sql("""select count(*) from "schemaMigration"""").query(Int::class.java).single()).isEqualTo(4)
            val rerun = Typed(interactive = false)
            assertThat(Cli(mapOf("DATABASE_URL" to database.url), rerun).run(listOf("db:migrate"))).isZero()
            assertThat(rerun.log).containsExactly("Applied 0005_totp_last_step.sql.", "Applied 0006_oidc.sql.", "Applied 0007_user_names.sql.", "Database is up to date.")
        } finally {
            database.close()
        }
    }
}

/** Ctrl-C and waits on the real terminal; the PTY tests type Ctrl-C at a prompt and at a wait. */
class ConsoleTerminalTest {
    @Test
    fun `Ctrl-C ends a wait with Stopped and no exit, and outside a prompt or wait prints Stopped and exits 1`() {
        val out = ByteArrayOutputStream()
        val err = ByteArrayOutputStream()
        val terminal = ConsoleTerminal(null, PrintStream(out, true))
        val exits = ArrayList<Int>()
        val waiting = java.util.concurrent.CompletableFuture<Throwable?>()
        val waiter = Thread.ofPlatform().start {
            waiting.complete(runCatching { terminal.pause(60_000) }.exceptionOrNull())
        }
        // Once the wait has begun, Ctrl-C ends it.
        while (waiter.state != Thread.State.TIMED_WAITING) Thread.sleep(5)
        val began = System.nanoTime()
        terminal.ctrlC(PrintStream(err, true)) { exits.add(it) }
        assertThat(waiting.get(10, java.util.concurrent.TimeUnit.SECONDS)).isInstanceOf(Stopped::class.java)
        assertThat(System.nanoTime() - began).isLessThan(10_000_000_000)
        waiter.join()
        assertThat(exits).isEmpty()
        assertThat(err.toString()).isEmpty()
        // The terminal's ^C stays on its own line.
        assertThat(out.toString()).isEqualTo("\n")
        // Nothing waiting: it stops the script itself.
        terminal.ctrlC(PrintStream(err, true)) { exits.add(it) }
        assertThat(exits).containsExactly(1)
        assertThat(err.toString()).isEqualTo("Stopped.\n")
        // A wait nobody stops just ends.
        terminal.pause(10)
        assertThat(ConsoleTerminal(null).interactive).isFalse()
    }

    @Test
    fun `Ctrl-C as the wait's notice prints ends the wait, so the script's closing lines still print`() {
        val out = ByteArrayOutputStream()
        val err = ByteArrayOutputStream()
        val terminal = ConsoleTerminal(null, PrintStream(out, true))
        val exits = ArrayList<Int>()
        val began = System.nanoTime()
        val stopped = runCatching {
            terminal.pause(60_000) {
                terminal.say("Waiting for the next code (up to 30 s).")
                terminal.ctrlC(PrintStream(err, true)) { exits.add(it) }
            }
        }.exceptionOrNull()
        assertThat(stopped).isInstanceOf(Stopped::class.java)
        assertThat(System.nanoTime() - began).isLessThan(10_000_000_000)
        assertThat(exits).isEmpty()
        assertThat(err.toString()).isEmpty()
        assertThat(out.toString()).isEqualTo("Waiting for the next code (up to 30 s).\n\n")
    }
}
