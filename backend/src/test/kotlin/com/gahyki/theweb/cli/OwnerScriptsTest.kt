package com.gahyki.theweb.cli

import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.config.DatabaseUrl
import com.gahyki.theweb.config.SettingError
import com.gahyki.theweb.invites.OwnerError
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import java.sql.Connection
import java.util.concurrent.Callable
import java.util.concurrent.Executors

/** owner:create, owner:reset, owner:check and owner:sign-out with the owner and members on Postgres. */
class OwnerScriptsTest {
    private lateinit var site: CliSite
    private lateinit var ownerId: String
    private lateinit var memberIds: List<String>

    private fun notOwner(email: String) =
        "$email is a member account, not the owner's. Run unset AUTH_OWNER_EMAIL, so the script reads the owner's email from the database."

    private fun notOwnerToCreate(email: String) =
        "$email is a member account, not the owner's. Run unset AUTH_OWNER_EMAIL, then run npm run owner:create again and type the owner's email."

    private fun refuses(message: String, work: () -> Any?) {
        assertThatThrownBy { work() }.isInstanceOf(OwnerError::class.java).hasMessage(message)
    }

    @BeforeEach
    fun start() {
        site = CliSite()
        memberIds = site.members()
        ownerId = site.owner().first
        site.fixtures.session(ownerId, createdAt = site.clock.instant())
        site.fixtures.session(ownerId, createdAt = site.clock.instant().plusSeconds(1))
    }

    @AfterEach
    fun stop() = site.close()

    @Test
    fun `every owner script refuses a member's email, says what to fix, and changes nothing`() {
        val unchanged = site.rowsOf(listOf(ownerId) + memberIds)
        val member = MEMBERS[0]
        val setup = site.setup()
        refuses(notOwner(member)) { setup.requireOwner(member) }
        refuses(notOwner(member)) { setup.signOutEverywhere(member) }
        refuses(notOwner(member)) { setup.readSignInRecord(member) }
        refuses(notOwner(member)) { setup.beginTotpEnrollment(member, MEMBER_PASSWORD) }
        refuses(notOwnerToCreate(member)) { setup.createOwnerIfMissing(member) }
        // Typed at owner:create's prompt, there is nothing to unset.
        refuses("$member is a member account, not the owner's. Run npm run owner:create again and type the owner's email.") {
            setup.createOwnerIfMissing(member, emailFromShell = false)
        }
        refuses(notOwner(member)) { setup.resetOwner(site.config(ownerEmail = member)) }
        refuses(notOwner(member)) { setup.checkOwner(site.config(ownerEmail = member), site.live(RecordingSender(site.clock))) }
        assertThat(site.rowsOf(listOf(ownerId) + memberIds)).isEqualTo(unchanged)
    }

    @Test
    fun `an email with no account is told about the owner alone, not the members`() {
        assertThat(site.setup().requireOwner(OWNER_EMAIL).id).isEqualTo(ownerId)
        refuses(
            "The owner account is for $OWNER_EMAIL; run unset AUTH_OWNER_EMAIL, so the script reads it from the database, or change the owner's email.",
        ) { site.setup().requireOwner("nobody@example.com") }
    }

    @Test
    fun `owner create refuses a second owner and a member's email`() {
        val unchanged = site.rowsOf(listOf(ownerId) + memberIds)
        refuses("An account already exists for the owner: $OWNER_EMAIL.") { site.setup().createOwner("new.owner@example.com", NEW_PASSWORD) }
        site.database.jdbc.sql("""update "user" set "role" = 'member' where "id" = ?""").param(ownerId).update()
        refuses("An account already exists for ${MEMBERS[0]}.") { site.setup().createOwner(MEMBERS[0], NEW_PASSWORD) }
        site.database.jdbc.sql("""update "user" set "role" = 'owner' where "id" = ?""").param(ownerId).update()
        assertThat(site.database.jdbc.sql("""select count(*) from "user"""").query(Int::class.java).single()).isEqualTo(1 + MEMBERS.size)
        assertThat(site.rowsOf(listOf(ownerId) + memberIds)).isEqualTo(unchanged)
    }

    @Test
    fun `the sign-in record holds only the owner's sessions, newest first, and two-factor row`() {
        val record = site.setup().readSignInRecord(OWNER_EMAIL)
        assertThat(record.sessions).hasSize(2)
        assertThat(record.sessions[0]["createdAt"] as java.time.Instant).isAfter(record.sessions[1]["createdAt"] as java.time.Instant)
        assertThat(record.twoFactor).isEqualTo(mapOf("failedVerificationCount" to 0, "lockedUntil" to null))
        // JSON.stringify(record, null, 2), dates as JavaScript writes them.
        assertThat(record.toJson()).startsWith("{\n  \"sessions\": [\n    {\n      \"createdAt\": \"2026-12-13T00:00:31.700Z\",\n")
        assertThat(record.toJson()).endsWith("  ],\n  \"twoFactor\": {\n    \"failedVerificationCount\": 0,\n    \"lockedUntil\": null\n  }\n}")
    }

    @Test
    fun `owner sign-out ends the owner's sessions and no member's`() {
        val members = site.rowsOf(memberIds)
        site.setup().signOutEverywhere(OWNER_EMAIL)
        assertThat(site.sessions(ownerId)).isZero()
        assertThat(site.rowsOf(memberIds)).isEqualTo(members)
        for (id in memberIds) assertThat(site.sessions(id)).isEqualTo(2)
    }

    @Test
    fun `owner reset replaces the owner and keeps every member's rows`() {
        val members = site.rowsOf(memberIds)
        val prompts = ResetPrompts({ NEW_PASSWORD })
        assertThat(site.setup(prompts).resetOwner(site.config())).isEqualTo(NEW_PASSWORD)
        assertThat(site.rowsOf(memberIds)).isEqualTo(members)
        // The owner's old user, password, two-factor and session rows are gone.
        assertThat(site.rowsOf(listOf(ownerId))).isEqualTo("\n\n\n")
        val owner = site.setup().requireOwner(OWNER_EMAIL)
        assertThat(owner.id).isNotEqualTo(ownerId)
        assertThat(owner.role).isEqualTo("owner")
        val enrollment = site.setup().beginTotpEnrollment(OWNER_EMAIL, NEW_PASSWORD)
        site.setup().finishTotpEnrollment(enrollment) { codeFor(enrollment.totpUri, site.clock.millis()) }
        assertThat(site.rowsOf(memberIds)).isEqualTo(members)
    }

    @Test
    fun `owner reset keeps the owner's first and last name on the new account, and no member's changes`() {
        site.database.jdbc.sql("""update "user" set "firstName" = 'Grace', "lastName" = 'Hopper' where "id" = ?""").param(ownerId).update()
        site.database.jdbc.sql("""update "user" set "firstName" = 'Not', "lastName" = 'Moved' where "id" = ?""").param(memberIds[0]).update()
        site.setup(ResetPrompts({ NEW_PASSWORD })).resetOwner(site.config())
        val names = { id: String -> site.database.jdbc.sql("""select "firstName", "lastName" from "user" where "id" = ?""").param(id).query { rs, _ -> rs.getString(1) to rs.getString(2) }.single() }
        val owner = site.setup().requireOwner(OWNER_EMAIL)
        assertThat(owner.id).isNotEqualTo(ownerId)
        assertThat(names(owner.id)).isEqualTo("Grace" to "Hopper")
        assertThat(names(memberIds[0])).isEqualTo("Not" to "Moved")
    }

    @Test
    fun `owner reset with a new secret names the members it locks out, shows the secret before the delete and at the end, and sets up TOTP with it`() {
        val members = site.rowsOf(memberIds)
        val secret = newSecret()
        val production = site.production(secret)
        val prompts = OwnerAnswers(NEW_PASSWORD, site.clock)
        val newSecret = NewSecret(secret, oldInShell = false)
        val withNew = site.setup(prompts, secret)
        val sender = RecordingSender(site.clock)
        val config = site.config(production.baseUrl).let { ScriptConfig(it.baseUrl, secret, it.databaseUrl, it.database, it.ownerEmail) }

        val password = withNew.resetOwner(config, newSecret)
        assertThat(withNew.finishSetup(config, password, site.live(sender), newSecret)).isTrue()
        val log = prompts.log
        assertThat(log.joinToString("\n").split(secret)).hasSize(3)
        val shown = log.indexOfFirst { secret in it }
        assertThat(log[shown].split("\n")).contains(secret)
        // After every other question that can stop the reset.
        assertThat(log.subList(0, shown).filter { Regex("^(ask|hidden|new): ").containsMatchIn(it) })
            .containsExactly("ask: Type $OWNER_EMAIL to delete the account and set it up again: ", "new: New password for $OWNER_EMAIL")
        assertThat(log.subList(shown + 1, shown + 3)).containsExactly(
            "\nNow set the new secret as Vercel's BETTER_AUTH_SECRET (Production) and redeploy; this reset waits for that" +
                " before it checks the live site.",
            "\nDeleting the account. If this stops before it prints the backup codes, run npm run owner:create once Vercel's" +
                " redeploy with the new secret is Ready, and paste the new secret when it asks. If that fails, run npm run" +
                " owner:reset again with another new password, answer no, and paste the new secret.",
        )
        // On screen when the run ends, on its own line again, next to where to save it.
        val closing = log.last()
        assertThat(closing.split("\n")).contains(secret)
        assertThat(closing).contains("Save it in your password manager and as Vercel's BETTER_AUTH_SECRET (Production)")
        assertThat(log.joinToString("\n")).doesNotContain("This shell still has")
        val warning = log.first { it.startsWith("\nWith a new BETTER_AUTH_SECRET") }
        assertThat(warning).contains(" 2 members can't sign in with it either, because their TOTP secrets need the old one")
        assertThat(log.indexOf(warning)).isLessThan(shown)

        assertThat(site.ownerTotpAs(secret)).isNotNull()
        assertThat(site.ownerTotpAs(site.secret)).isNull()
        assertThat(site.rowsOf(memberIds)).isEqualTo(members)
    }

    @Test
    fun `owner reset with a new secret changes nothing and shows no secret if the owner stops before the delete`() {
        val unchanged = site.rowsOf(listOf(ownerId) + memberIds)
        val secret = newSecret()
        val newSecret = NewSecret(secret, oldInShell = true)
        val stops = listOf(
            ResetPrompts({ NEW_PASSWORD }, { "someone@example.com" }) to "Not confirmed; nothing changed.",
            ResetPrompts({ "too short" }) to "The password must be 12–128 characters.",
            ResetPrompts({ OWNER_PASSWORD }) to "That is the current password; choose a new one. Nothing changed.",
            // A new password a terminal that lost a character would give (H9).
            ResetPrompts({ "a long passphrase \ufffd typed" }) to
                "The password can't contain control characters, unpaired surrogates or U+FFFD (a character that didn't decode).",
            ResetPrompts({ "a long passphrase \u0007 typed" }) to
                "The password can't contain control characters, unpaired surrogates or U+FFFD (a character that didn't decode).",
        )
        for ((prompts, message) in stops) {
            assertThatThrownBy { site.setup(prompts, secret).resetOwner(site.config(), newSecret) }.hasMessage(message)
            assertThat(site.rowsOf(listOf(ownerId) + memberIds)).isEqualTo(unchanged)
            assertThat((prompts.said + prompts.asked).joinToString("\n")).doesNotContain(secret)
            assertThat(prompts.asked).containsExactly("Type $OWNER_EMAIL to delete the account and set it up again: ")
        }
        // A setup that would encrypt with another secret is refused before anything is said.
        refuses("Better Auth would use BETTER_AUTH_SECRETS from this shell, not the new secret. Unset it; nothing changed.") {
            site.setup(Silent).resetOwner(site.config(), newSecret)
        }
        // So is BETTER_AUTH_SECRETS in the shell, which the TypeScript backend would encrypt with.
        refuses("Better Auth would use BETTER_AUTH_SECRETS from this shell, not the new secret. Unset it; nothing changed.") {
            site.setup(Silent, secret, mapOf("BETTER_AUTH_SECRETS" to "1:$secret")).resetOwner(site.config(), newSecret)
        }
        assertThat(site.rowsOf(listOf(ownerId) + memberIds)).isEqualTo(unchanged)
    }

    @Test
    fun `owner reset with a new secret reads the sign-in record again after the new password, once the secret is shown`() {
        val secret = newSecret()
        val prompts = ResetPrompts({
            site.fixtures.session(ownerId, createdAt = site.clock.instant().plusSeconds(5))
            NEW_PASSWORD
        })
        site.setup(prompts, secret).resetOwner(site.config(), NewSecret(secret, oldInShell = false))
        val shown = prompts.said.indexOfFirst { secret in it }
        assertThat(prompts.said[shown + 1]).startsWith("The record changed while you typed")
    }

    @Test
    fun `owner reset with a new secret says to unset the old one only when this shell exports it`() {
        val secret = newSecret()
        val unset = " This shell still has the old BETTER_AUTH_SECRET: run unset BETTER_AUTH_SECRET before the next owner script, so it asks for the new one."
        val exported = ResetPrompts({ NEW_PASSWORD })
        site.setup(exported, secret).resetOwner(site.config(), NewSecret(secret, oldInShell = true))
        assertThat(exported.said.last()).endsWith("answer no, and paste the new secret.$unset")
        assertThat(exported.said.count { "This shell still has" in it }).isEqualTo(1)
    }

    @Test
    fun `owner reset with a new secret names a single member as 1 member, and counts premium accounts with them`() {
        fun warning(): String {
            val secret = newSecret()
            val stopped = ResetPrompts({ NEW_PASSWORD }, { "someone@example.com" })
            assertThatThrownBy { site.setup(stopped, secret).resetOwner(site.config(), NewSecret(secret, false)) }.hasMessageContaining("Not confirmed")
            return stopped.said.first { it.startsWith("\nWith a new") }
        }
        fun delete(id: String) = site.database.jdbc.sql("""delete from "user" where "id" = ?""").param(id).update()
        delete(memberIds[1])
        assertThat(warning()).contains(
            " 1 member can't sign in with it either, because their TOTP secret needs the old one: remove them and invite them again ",
        )
        val premium = listOf("premium@example.com", "premium.two@example.com").map {
            site.fixtures.person(it, Role.PREMIUM.wire, now = site.clock.instant(), name = "Premium").id
        }
        assertThat(warning()).contains(
            " every session ends, premium accounts' and members' too. 1 member and 2 premium accounts can't sign in with it either," +
                " because their TOTP secrets need the old one: remove them and invite them again with the same role (Members in docs/owner-sign-in.md). ",
        )
        delete(memberIds[0])
        delete(premium[1])
        assertThat(warning()).contains(" 1 premium account can't sign in with it either, because their TOTP secret needs the old one")
        delete(premium[0])
        assertThat(warning()).contains(" No members or premium accounts are registered, so no one else is locked out. ")
    }

    @Test
    fun `an owner script given a premium account's email names it as premium`() {
        val email = "premium@example.com"
        site.fixtures.person(email, Role.PREMIUM.wire, now = site.clock.instant(), name = "Premium")
        refuses("$email is a premium account, not the owner's. Run unset AUTH_OWNER_EMAIL, so the script reads the owner's email from the database.") {
            site.setup().requireOwner(email)
        }
        refuses("$email is a premium account, not the owner's. Run npm run owner:create again and type the owner's email.") {
            site.setup().createOwnerIfMissing(email, emailFromShell = false)
        }
    }

    @Test
    fun `turning TOTP on ends every session the owner had before it, and no member's`() {
        site.database.jdbc.sql("""delete from "twoFactor" where "userId" = ?""").param(ownerId).update()
        site.database.jdbc.sql("""update "user" set "twoFactorEnabled" = false where "id" = ?""").param(ownerId).update()
        val members = memberIds.sumOf(site::sessions)
        assertThat(site.sessions(ownerId)).isEqualTo(2)
        val setup = site.setup()
        val enrollment = setup.beginTotpEnrollment(OWNER_EMAIL, OWNER_PASSWORD)
        // Starting setup ends nothing; the accepted code does.
        assertThat(site.sessions(ownerId)).isEqualTo(2)
        setup.finishTotpEnrollment(enrollment) { codeFor(enrollment.totpUri, site.clock.millis()) }
        assertThat(site.sessions(ownerId)).isZero()
        assertThat(memberIds.sumOf(site::sessions)).isEqualTo(members).isPositive()
    }

    @Test
    fun `enrollment stores the accepted step, so that code works only once`() {
        val step = site.database.jdbc.sql("""select "lastAcceptedStep" from "twoFactor" where "userId" = ?""").param(ownerId).query(Long::class.java).single()
        assertThat(step).isEqualTo(site.clock.millis() / 30_000)
        val verified = site.database.jdbc.sql("""select "verified" from "twoFactor" where "userId" = ?""").param(ownerId).query(Boolean::class.java).single()
        assertThat(verified).isTrue()
    }

    @Test
    fun `a wrong code asks again up to 3 tries, then stops with TOTP off, and other digits or spaces are just wrong codes`() {
        val email = "second.owner@example.com"
        site.database.jdbc.sql("""delete from "user" where "id" = ?""").param(ownerId).update()
        val setup = site.setup()
        setup.createOwner(email, NEW_PASSWORD)
        val enrollment = setup.beginTotpEnrollment(email, NEW_PASSWORD)
        val right = codeFor(enrollment.totpUri, site.clock.millis())
        val wrong = if (right == "000000") "111111" else "000000"
        val retries = ArrayList<Boolean>()
        assertThatThrownBy { setup.finishTotpEnrollment(enrollment) { retries.add(it); wrong } }.hasMessageStartingWith("Invalid code 3 times")
        assertThat(retries).containsExactly(false, true, true)
        assertThat(site.store.findUserByEmail(email)!!.twoFactorEnabled).isFalse()
        val fresh = setup.beginTotpEnrollment(email, NEW_PASSWORD)
        val code = codeFor(fresh.totpUri, site.clock.millis())
        val arabic = code.map { '\u0660' + (it - '0') }.joinToString("")
        val answers = ArrayDeque(listOf("${code.substring(0, 3)} ${code.substring(3)}", arabic, code))
        assertThat(setup.finishTotpEnrollment(fresh) { answers.removeFirst() }).isEqualTo(site.clock.millis() / 30_000)
        assertThat(answers).isEmpty()
        assertThat(site.store.findUserByEmail(email)!!.twoFactorEnabled).isTrue()
    }

    @Test
    fun `owner create makes the owner with the owner role, next to the members, and refuses a new email the new rule refuses`() {
        site.database.jdbc.sql("""delete from "user" where "id" = ?""").param(ownerId).update()
        val unchanged = site.rowsOf(memberIds)
        // zod's rule takes these; a new account's email needs the stricter one (H6).
        for (email in listOf("owner@bad-.example.com", "o@${"a".repeat(64)}.com", "${"o".repeat(65)}@example.com")) {
            val prompts = Typed()
            assertThatThrownBy { site.setup(prompts).createOwnerIfMissing(email) }.isInstanceOf(OwnerError::class.java)
                .hasMessageStartingWith("$email can't be a new account's email:")
            assertThat(prompts.log).isEmpty()
        }
        val prompts = object : Typed() {
            override fun askNewPassword(label: String): String = OWNER_PASSWORD.also { log.add("new: $label") }
        }
        site.setup(prompts).createOwnerIfMissing(OWNER_EMAIL)
        assertThat(prompts.log).containsExactly("new: Password for $OWNER_EMAIL", "Account created.")
        assertThat(site.setup().requireOwner(OWNER_EMAIL).role).isEqualTo("owner")
        assertThat(site.rowsOf(memberIds)).isEqualTo(unchanged)
    }

    @Test
    fun `owner create refuses a new password with U+FFFD or a control character, and makes no account`() {
        site.database.jdbc.sql("""delete from "user" where "id" = ?""").param(ownerId).update()
        for (password in listOf("a long passphrase \ufffd typed", "a long passphrase\u001b[2K typed", "a long passphrase \ud800 typed")) {
            val prompts = object : Typed() {
                override fun askNewPassword(label: String): String = password
            }
            assertThatThrownBy { site.setup(prompts).createOwnerIfMissing(OWNER_EMAIL) }
                .hasMessage("The password can't contain control characters, unpaired surrogates or U+FFFD (a character that didn't decode).")
            assertThat(site.store.findUserByEmail(OWNER_EMAIL)).isNull()
        }
    }

    @Test
    fun `an existing owner without TOTP is asked the password, and a wrong one stops before any setup`() {
        site.database.jdbc.sql("""delete from "twoFactor" where "userId" = ?""").param(ownerId).update()
        site.database.jdbc.sql("""update "user" set "twoFactorEnabled" = false where "id" = ?""").param(ownerId).update()
        val prompts = Typed(listOf("not the password at all"))
        val password = site.setup(prompts).createOwnerIfMissing(OWNER_EMAIL)
        assertThat(prompts.log).containsExactly("hidden: Password for $OWNER_EMAIL: ")
        refuses("That isn't the password for $OWNER_EMAIL.") { site.setup().beginTotpEnrollment(OWNER_EMAIL, password) }
        assertThat(site.store.twoFactor(ownerId)).isNull()
    }

    @Test
    fun `TOTP already on stops owner create`() {
        refuses("Two-factor sign-in is already set up for $OWNER_EMAIL. To start over, run npm run owner:reset.") {
            site.setup().createOwnerIfMissing(OWNER_EMAIL)
        }
    }
}

/** The one-owner rules, held by Postgres's own constraints. */
class OneOwnerTest {
    private lateinit var site: CliSite

    @BeforeEach
    fun start() {
        site = CliSite()
        site.fixtures.person("member@example.com", now = site.clock.instant(), name = "Member")
    }

    @AfterEach
    fun stop() = site.close()

    private fun roles() = site.database.jdbc.sql("""select "email" || ' ' || "role" from "user" order by "email"""").query(String::class.java).list()

    @Test
    fun `two owner creates at once leave exactly one owner, with a password, and no stray rows`() {
        val pool = Executors.newFixedThreadPool(2)
        val connections = ArrayList<Connection>()
        try {
            val results = listOf(OWNER_EMAIL to OWNER_PASSWORD, "second@example.com" to NEW_PASSWORD).map { (email, password) ->
                val connection = site.connect(site.database.parsed).also(connections::add)
                val setup = OwnerSetup(OwnerStore(ScriptDb(connection).db), Silent, site.secret, site.clock, emptyMap())
                pool.submit(Callable { runCatching { setup.createOwner(email, password) } })
            }.map { it.get() }
            assertThat(results.count { it.isSuccess }).isEqualTo(1)
            assertThat(results.first { it.isFailure }.exceptionOrNull()).hasMessageMatching("An account already exists for the owner.*")
            val ownerId = results.first { it.isSuccess }.getOrThrow()
            assertThat(roles()).hasSize(2).contains("member@example.com member")
            assertThat(site.database.jdbc.sql("""select "userId" from "account" where "userId" = ?""").param(ownerId).query(String::class.java).list()).hasSize(1)
            assertThat(site.database.jdbc.sql("""select count(*) from "account" a join "user" u on u."id" = a."userId" where u."role" = 'owner'""").query(Int::class.java).single()).isEqualTo(1)
        } finally {
            pool.shutdown()
        }
    }

    @Test
    fun `when owner create's own check misses the owner, the one-owner index still refuses`() {
        site.setup().createOwner(OWNER_EMAIL, OWNER_PASSWORD)
        val unchanged = roles()
        // Past the script's own check: the store alone, as a race would reach it.
        assertThatThrownBy { site.store.createOwner("third@example.com", "hash:hash", site.clock.instant()) }.hasMessage("An account already exists for the owner.")
        assertThat(roles()).isEqualTo(unchanged)
        assertThat(site.database.jdbc.sql("""select count(*) from "account"""").query(Int::class.java).single()).isEqualTo(2)
    }

    @Test
    fun `a member can't be turned into a second owner, even past the scripts`() {
        site.setup().createOwner(OWNER_EMAIL, OWNER_PASSWORD)
        val unchanged = roles()
        assertThatThrownBy { site.database.jdbc.sql("""update "user" set "role" = 'owner' where "email" = 'member@example.com'""").update() }
            .hasMessageContaining("user_one_owner_idx")
        assertThatThrownBy { site.database.jdbc.sql("""update "user" set "role" = 'admin' where "email" = 'member@example.com'""").update() }
            .hasMessageContaining("user_role_check")
        assertThat(roles()).isEqualTo(unchanged)
    }

    @Test
    fun `the docs' SQL moves the owner, and only the owner, to an email typed with capitals`() {
        site.setup().createOwner(OWNER_EMAIL, OWNER_PASSWORD)
        val move = Regex("update \"user\" set \"email\" = [^`]*").find(Docs.ownerSignIn)!!.value
        assertThat(site.database.jdbc.sql(move.replace("you@example.com", "Moved@Example.com")).update()).isEqualTo(1)
        assertThat(roles()).containsExactly("member@example.com member", "moved@example.com owner")
        assertThat(site.setup().requireOwner("moved@example.com").email).isEqualTo("moved@example.com")
    }
}

/** docs/owner-sign-in.md, which the hosting section owns; these tests only read it. */
object Docs {
    val ownerSignIn: String by lazy { java.nio.file.Files.readString(com.gahyki.theweb.support.Repo.root.resolve("docs/owner-sign-in.md")) }
}

/** The settings a script asks for, and their order. */
class ScriptSettingsTest {
    private lateinit var site: CliSite
    private val connected = ArrayList<DatabaseUrl>()
    private var ended = 0

    private val pasted = "postgres://neondb_owner:a-database-password@127.0.0.1:5432/neondb"
    private val urlQuestion = "ask: $URL_PROMPT"
    private val databaseQuestion = "hidden: $DATABASE_PROMPT"
    private val secretQuestion = "hidden: $PASTE_SECRET"
    private val yesNo = "ask: $YES_NO"

    @BeforeEach
    fun start() {
        site = CliSite()
        site.members()
        site.owner()
    }

    @AfterEach
    fun stop() = site.close()

    /** Every connection lands on the test database, whatever URL was given; closes are counted. */
    private fun connect(url: DatabaseUrl): Connection {
        connected.add(url)
        val real = site.connect(url)
        return java.lang.reflect.Proxy.newProxyInstance(Connection::class.java.classLoader, arrayOf(Connection::class.java)) { _, method, args ->
            if (method.name == "close") ended++
            try {
                method.invoke(real, *(args ?: emptyArray()))
            } catch (error: java.lang.reflect.InvocationTargetException) {
                throw error.targetException
            }
        } as Connection
    }

    private fun open(prompts: Prompts, owner: OwnerSource, env: Map<String, String>, secret: ((String?) -> String?)? = null) =
        ScriptSettings(env, prompts, ::connect).open(owner, secret)

    private fun resetSecret(prompts: Prompts, made: BooleanArray? = null): (String?) -> String? = { shell ->
        val choice = chooseResetSecret(prompts, shell)
        made?.set(0, choice.made)
        choice.secret
    }

    @Test
    fun `on a terminal with nothing exported - BETTER_AUTH_URL with Enter for the default, the database URL hidden, the owner from the database, then the secret hidden`() {
        // Spaces around a pasted copy are dropped: kept, they would make the secret another key.
        val prompts = Typed(listOf("", " $pasted ", " ${site.secret} "))
        open(prompts, OwnerSource.DATABASE, emptyMap()).use { opened ->
            assertThat(prompts.log).containsExactly(urlQuestion, databaseQuestion, "Owner: $OWNER_EMAIL", secretQuestion)
            assertThat(opened.config.baseUrl).isEqualTo("https://app.gahyki.com")
            // One direct URL serves as DATABASE_URL_UNPOOLED and DATABASE_URL, and one connection reads the owner and runs the script.
            assertThat(opened.config.databaseUrl).isEqualTo(pasted)
            assertThat(connected.map { it.host to it.database }).containsExactly("127.0.0.1" to "neondb")
            assertThat(listOf(opened.config.ownerEmail, opened.config.secret)).containsExactly(OWNER_EMAIL, site.secret)
            assertThat(opened.fromShell).isEqualTo(FromShell(ownerEmail = false, secret = false))
        }
        assertThat(ended).isEqualTo(1)
        assertThat(prompts.log.joinToString("\n")).doesNotContain("a-database-password").doesNotContainPattern("[0-9a-f]{64}")
    }

    @Test
    fun `owner create asks for the owner's email, checked as AUTH_OWNER_EMAIL is, and reads no owner`() {
        val prompts = Typed(listOf(ORIGIN, pasted, " New.Owner@Example.com ", site.secret))
        open(prompts, OwnerSource.ASK, emptyMap()).use { opened ->
            assertThat(prompts.log).containsExactly(urlQuestion, databaseQuestion, "ask: Owner email: ", secretQuestion)
            assertThat(listOf(opened.config.baseUrl, opened.config.ownerEmail)).containsExactly(ORIGIN, "new.owner@example.com")
        }
        assertThatThrownBy { open(Typed(listOf(ORIGIN, pasted, "not an email")), OwnerSource.ASK, emptyMap()) }
            .isInstanceOf(SettingError::class.java).hasMessage("AUTH_OWNER_EMAIL must be an email address.")
        // zod's rule now, where any x@y.z used to pass.
        assertThatThrownBy { open(Typed(listOf(ORIGIN, pasted, "a!b@example.com")), OwnerSource.ASK, emptyMap()) }
            .hasMessage("AUTH_OWNER_EMAIL must be an email address.")
    }

    @Test
    fun `values exported in the shell are used without asking, DATABASE_URL_UNPOOLED ahead of DATABASE_URL`() {
        val env = mapOf(
            "BETTER_AUTH_URL" to ORIGIN,
            "BETTER_AUTH_SECRET" to site.secret,
            "DATABASE_URL_UNPOOLED" to pasted,
            "DATABASE_URL" to "postgres://pooled@127.0.0.1:5432/pooled",
            "AUTH_OWNER_EMAIL" to OWNER_EMAIL,
        )
        for (owner in OwnerSource.entries) {
            val prompts = Typed()
            open(prompts, owner, env).use { opened ->
                assertThat(prompts.log).isEmpty()
                assertThat(listOf(opened.config.baseUrl, opened.config.secret, opened.config.databaseUrl, opened.config.ownerEmail))
                    .containsExactly(ORIGIN, site.secret, pasted, OWNER_EMAIL)
                assertThat(opened.fromShell).isEqualTo(FromShell(ownerEmail = true, secret = true))
            }
        }
        // Each one alone, too: only the others are asked.
        val urlOnly = Typed(listOf(ORIGIN))
        open(urlOnly, OwnerSource.DATABASE, env - "BETTER_AUTH_URL").close()
        assertThat(urlOnly.log).containsExactly(urlQuestion)
        val pooledOnly = Typed(listOf(site.secret))
        open(pooledOnly, OwnerSource.DATABASE, env + mapOf("DATABASE_URL_UNPOOLED" to "", "BETTER_AUTH_SECRET" to "")).use {
            assertThat(pooledOnly.log).containsExactly(secretQuestion)
            assertThat(it.config.databaseUrl).isEqualTo(env["DATABASE_URL"])
        }
    }

    @Test
    fun `on a terminal, an exported value is checked before any question, owner reset's yes or no too`() {
        val wrong = listOf(
            mapOf("BETTER_AUTH_URL" to "http://example.com") to "BETTER_AUTH_URL must use https (http is allowed only for localhost and *.localhost).",
            mapOf("DATABASE_URL_UNPOOLED" to "mysql://root@db.example.com/site") to "DATABASE_URL must be a postgres:// connection string.",
            mapOf("DATABASE_URL" to "mysql://root@db.example.com/site") to "DATABASE_URL must be a postgres:// connection string.",
            mapOf("DATABASE_URL" to "postgres://u@db.example.com/site?sslmode=require&options=-c") to
                "DATABASE_URL may set only the query parameters sslmode and channel_binding.",
            mapOf("AUTH_OWNER_EMAIL" to "not an email") to "AUTH_OWNER_EMAIL must be an email address.",
            mapOf("BETTER_AUTH_SECRET" to "too short") to "BETTER_AUTH_SECRET must be a random value of at least 32 characters.",
            // A value the JDK couldn't decode in this locale (H28).
            mapOf("AUTH_OWNER_EMAIL" to "own\ufffdr@example.com") to
                "AUTH_OWNER_EMAIL holds U+FFFD, a character that didn't decode; run with a UTF-8 locale (LANG=C.UTF-8).",
        )
        for ((env, message) in wrong) {
            val prompts = Typed()
            assertThatThrownBy { open(prompts, OwnerSource.ASK, env) }.hasMessage(message)
            assertThat(prompts.log).isEmpty()
            // owner:reset checks an exported secret only once no keeps it.
            if ("BETTER_AUTH_SECRET" !in env) {
                val reset = Typed()
                assertThatThrownBy { open(reset, OwnerSource.DATABASE, env, resetSecret(reset)) }.hasMessage(message)
                assertThat(reset.log).isEmpty()
            }
        }
        assertThat(connected).isEmpty()
    }

    @Test
    fun `with AUTH_OWNER_EMAIL exported, it is used, and the owner checks stay`() {
        val member = MEMBERS[0]
        val prompts = Typed()
        val env = mapOf("BETTER_AUTH_URL" to ORIGIN, "BETTER_AUTH_SECRET" to site.secret, "DATABASE_URL" to pasted, "AUTH_OWNER_EMAIL" to member)
        open(prompts, OwnerSource.DATABASE, env).use { opened ->
            assertThat(prompts.log).isEmpty()
            val setup = OwnerSetup(OwnerStore(opened.database.db), prompts, opened.config.secret, site.clock, env)
            assertThatThrownBy { setup.requireOwner(opened.config.ownerEmail) }.hasMessageStartingWith("$member is a member account, not the owner's.")
            assertThatThrownBy { setup.signOutEverywhere(opened.config.ownerEmail) }.hasMessageStartingWith("$member is a member account, not the owner's.")
        }
    }

    @Test
    fun `off a terminal, a missing setting is an error as before, and nothing is asked or read`() {
        val env = mapOf("BETTER_AUTH_URL" to ORIGIN, "BETTER_AUTH_SECRET" to site.secret, "DATABASE_URL_UNPOOLED" to pasted, "AUTH_OWNER_EMAIL" to OWNER_EMAIL)
        val missing = listOf(
            emptyMap<String, String>() to SET_ALL,
            env - "BETTER_AUTH_URL" to "Missing BETTER_AUTH_URL.",
            env - "DATABASE_URL_UNPOOLED" to "Missing DATABASE_URL.",
            env - "AUTH_OWNER_EMAIL" to "Missing AUTH_OWNER_EMAIL.",
            env - "BETTER_AUTH_SECRET" to "Missing BETTER_AUTH_SECRET.",
        )
        for ((shell, message) in missing) {
            for (owner in OwnerSource.entries) {
                val prompts = Typed(interactive = false)
                assertThatThrownBy { open(prompts, owner, shell) }.hasMessage(message)
                assertThat(prompts.log).isEmpty()
            }
        }
        assertThat(connected).isEmpty()
        assertThat(ended).isZero()
    }

    @Test
    fun `typed settings are checked as exported ones are, and a wrong one stops before the next question`() {
        val wrong = listOf(
            listOf("http://example.com") to "BETTER_AUTH_URL must use https (http is allowed only for localhost and *.localhost).",
            listOf("https://app.gahyki.com/sign-in") to "BETTER_AUTH_URL must be a bare origin, e.g. https://example.com.",
            listOf("", "mysql://root@127.0.0.1/site") to "DATABASE_URL must be a postgres:// connection string.",
            listOf("", "postgres://owner:pw@ep-example.neon.tech/neondb") to "DATABASE_URL must set sslmode=verify-full (or require) for a remote database.",
            listOf("", pasted, "too short") to "BETTER_AUTH_SECRET must be a random value of at least 32 characters.",
            listOf("", pasted, "") to "Missing BETTER_AUTH_SECRET.",
            // A pasted value that lost a character in this locale (H28).
            listOf("", "postgres://neondb_owner:a-database-p\ufffdssword@127.0.0.1:5432/neondb") to
                "DATABASE_URL holds U+FFFD, a character that didn't decode; run with a UTF-8 locale (LANG=C.UTF-8).",
        )
        for ((answers, message) in wrong) {
            val prompts = Typed(answers)
            assertThatThrownBy { open(prompts, OwnerSource.DATABASE, emptyMap()) }.hasMessage(message)
            assertThat(prompts.log.count { Regex("^(ask|hidden): ").containsMatchIn(it) }).isEqualTo(answers.size)
        }
        // http is allowed for a *.localhost sign-in host, as the server allows it.
        open(Typed(listOf("http://app.localhost:4176", pasted, site.secret)), OwnerSource.DATABASE, emptyMap()).use {
            assertThat(it.config.baseUrl).isEqualTo("http://app.localhost:4176")
        }
        // owner:create asks the email next, so a wrong database URL stops before that.
        val create = Typed(listOf("", "mysql://root@127.0.0.1/site"))
        assertThatThrownBy { open(create, OwnerSource.ASK, emptyMap()) }.hasMessage("DATABASE_URL must be a postgres:// connection string.")
        assertThat(create.log).containsExactly(urlQuestion, databaseQuestion)
        // Every connection it made was closed.
        assertThat(ended).isEqualTo(connected.size)
    }

    @Test
    fun `owner reset asks yes or no first - no asks for the secret hidden, where Enter keeps the shell's - then the settings and the owner`() {
        val made = BooleanArray(1)
        val yes = Typed(listOf("yes", "", pasted))
        open(yes, OwnerSource.DATABASE, emptyMap(), resetSecret(yes, made)).use { fresh ->
            assertThat(yes.log).containsExactly(yesNo, urlQuestion, databaseQuestion, "Owner: $OWNER_EMAIL")
            assertThat(made[0]).isTrue()
            assertThat(fresh.config.secret).matches("[0-9a-f]{64}").isNotEqualTo(site.secret)
            assertThat(fresh.fromShell.secret).isFalse()
        }
        val no = Typed(listOf("maybe", "", "No", " ${site.secret} ", "", pasted))
        open(no, OwnerSource.DATABASE, emptyMap(), resetSecret(no, made)).use { pastedRun ->
            assertThat(no.log).containsExactly(yesNo, yesNo, yesNo, secretQuestion, urlQuestion, databaseQuestion, "Owner: $OWNER_EMAIL")
            assertThat(made[0]).isFalse()
            assertThat(pastedRun.config.secret).isEqualTo(site.secret)
        }
        val shell = mapOf("BETTER_AUTH_URL" to ORIGIN, "DATABASE_URL" to pasted, "BETTER_AUTH_SECRET" to site.secret)
        val enter = Typed(listOf("n", ""))
        open(enter, OwnerSource.DATABASE, shell, resetSecret(enter)).use { entered ->
            assertThat(listOf(entered.config.secret, entered.fromShell.secret)).containsExactly(site.secret, true)
            assertThat(enter.log).containsExactly(yesNo, "hidden: $PASTE_OR_KEEP_SECRET", "Owner: $OWNER_EMAIL")
        }
        val other = newSecret()
        val otherOne = Typed(listOf(" N ", other))
        open(otherOne, OwnerSource.DATABASE, shell, resetSecret(otherOne)).use {
            assertThat(listOf(it.config.secret, it.fromShell.secret)).containsExactly(other, false)
        }
        // Yes needs no secret in the shell, and ignores one that is there, even one that isn't valid.
        val ignored = Typed(listOf("Y"))
        open(ignored, OwnerSource.DATABASE, shell + ("BETTER_AUTH_SECRET" to "too short"), resetSecret(ignored)).use {
            assertThat(it.config.secret).matches("[0-9a-f]{64}")
        }
        // A wrong paste, or Enter with nothing exported, stops before the other settings.
        for (answer in listOf("too short", "")) {
            val stopped = Typed(listOf("no", answer))
            assertThatThrownBy { open(stopped, OwnerSource.DATABASE, emptyMap(), resetSecret(stopped)) }
                .hasMessage("BETTER_AUTH_SECRET must be a random value of at least 32 characters.")
            assertThat(stopped.log).containsExactly(yesNo, secretQuestion)
        }
        val short = Typed(listOf("no", ""))
        assertThatThrownBy { open(short, OwnerSource.DATABASE, shell + ("BETTER_AUTH_SECRET" to "too short"), resetSecret(short)) }
            .hasMessage("BETTER_AUTH_SECRET must be a random value of at least 32 characters.")
    }

    @Test
    fun `the owner's email from the database is the one account with the owner role`() {
        assertThat(site.store.ownerEmail()).isEqualTo(OWNER_EMAIL)
        site.database.jdbc.sql("""delete from "user" where "role" = 'owner'""").update()
        val create = "No account has the owner role yet. Run npm run owner:create."
        assertThatThrownBy { site.store.ownerEmail() }.hasMessage(create)
        val prompts = Typed(listOf("", pasted))
        assertThatThrownBy { open(prompts, OwnerSource.DATABASE, emptyMap()) }.hasMessage(create)
        assertThat(prompts.log).containsExactly(urlQuestion, databaseQuestion)
        assertThat(ended).isEqualTo(1)
    }

    @Test
    fun `a database missing a migration stops the script before it reads the owner`() {
        // The test database has every migration but no ledger; a ledger without 0005 is a database from before it.
        site.database.jdbc.sql(com.gahyki.theweb.db.Migrator.LEDGER).update()
        for (migration in com.gahyki.theweb.support.Repo.migrations.filter { it.name != "0005_totp_last_step.sql" }) {
            site.database.jdbc.sql("""insert into "schemaMigration" ("name") values (?)""").param(migration.name).update()
        }
        val prompts = Typed(listOf("", pasted))
        assertThatThrownBy { open(prompts, OwnerSource.DATABASE, emptyMap()) }
            .hasMessage("The database is missing a migration; run npm run db:migrate.\n\nNot applied yet: 0005_totp_last_step.sql.")
        assertThat(prompts.log).containsExactly(urlQuestion, databaseQuestion)
    }

    @Test
    fun `with members and no owner, the scripts say to run owner create, and an owner made before invites is told how to be the owner again`() {
        site.database.jdbc.sql("""delete from "user" where "role" = 'owner'""").update()
        val setup = site.setup()
        val create = "No account for $OWNER_EMAIL. Run npm run owner:create."
        assertThatThrownBy { setup.requireOwner(OWNER_EMAIL) }.hasMessage(create)
        assertThatThrownBy { setup.signOutEverywhere(OWNER_EMAIL) }.hasMessage(create)
        assertThatThrownBy { setup.checkOwner(site.config(), site.live(RecordingSender(site.clock))) }.hasMessage(create)
        assertThatThrownBy { setup.createOwner(MEMBERS[1], NEW_PASSWORD) }.hasMessage("An account already exists for ${MEMBERS[1]}.")
        // Those scripts wrote no role, so 0003's default made the account a member.
        site.fixtures.person(OWNER_EMAIL, Role.MEMBER.wire, now = site.clock.instant(), name = "Owner")
        val told = "$OWNER_EMAIL is a member account, made by an owner script from before invites. To make it the owner again, see Set up step 4 in docs/owner-sign-in.md."
        val unchanged = site.everyRow()
        assertThatThrownBy { setup.requireOwner(OWNER_EMAIL) }.hasMessage(told)
        assertThatThrownBy { setup.signOutEverywhere(OWNER_EMAIL) }.hasMessage(told)
        assertThatThrownBy { setup.createOwnerIfMissing(OWNER_EMAIL) }.hasMessage(told)
        assertThatThrownBy { setup.resetOwner(site.config()) }.hasMessage(told)
        assertThatThrownBy { setup.checkOwner(site.config(), site.live(RecordingSender(site.clock))) }.hasMessage(told)
        assertThat(site.everyRow()).isEqualTo(unchanged)
    }

    @Test
    fun `two owner-role accounts - a script that reads the owner from the database stops and asks nothing more, and reset refuses naming neither`() {
        // Postgres's one-owner index rules this out; without it, as on a database before 0003.
        site.database.jdbc.sql("drop index \"user_one_owner_idx\"").update()
        site.fixtures.person("second@example.com", Role.OWNER.wire, now = site.clock.instant(), name = "Owner")
        val two = "More than one account has the owner role."
        assertThatThrownBy { site.store.ownerEmail() }.hasMessage(two)
        val prompts = Typed(listOf("", pasted))
        assertThatThrownBy { open(prompts, OwnerSource.DATABASE, emptyMap()) }.hasMessage(two)
        assertThat(prompts.log).containsExactly(urlQuestion, databaseQuestion)
        val unchanged = site.everyRow()
        assertThatThrownBy { site.setup().resetOwner(site.config()) }.hasMessage("More than one account has the owner role; nothing changed.")
        assertThatThrownBy { site.setup().requireOwner("nobody@example.com") }.hasMessage("No account for nobody@example.com.")
        assertThat(site.everyRow()).isEqualTo(unchanged)
    }

    @Test
    fun `Enter at the BETTER_AUTH_URL prompt gives a host that vercel json sends the sign-in API to, as the docs say`() {
        val host = java.net.URI(DEFAULT_SITE).host
        val rewrite = VercelRewrites.read().firstOrNull { rule ->
            VercelRewrites.source(rule.source).matches("/api/auth/sign-in/email") && rule.has.all { it == host } && host !in rule.missing
        }
        assertThat(rewrite).isNotNull()
        // Today's functions shape sends it to /api; the services shape to the api service.
        assertThat(rewrite!!.destination).isIn("/api", "service:api")
        assertThat(Docs.ownerSignIn).contains("- `BETTER_AUTH_URL`: press Enter for `$DEFAULT_SITE`.")
    }

    @Test
    fun `the docs quote the first question, the stop message and the log lines as the scripts and logs show them`() {
        assertThat(Docs.ownerSignIn).contains("`Make a new BETTER_AUTH_SECRET? (yes/no)`")
        assertThat(Docs.ownerSignIn).contains("\"$UNREADABLE_SECRET_STOP\"")
        for (whose in listOf("the owner's", "this member's", "this premium account's")) {
            assertThat(Docs.ownerSignIn).contains("\"Sign-in: BETTER_AUTH_SECRET can't read $whose TOTP secret\"")
        }
        for (sql in listOf(
            "delete from \"session\" where [^`]*",
            "delete from \"user\" where [^`]*",
            "select \"role\" from \"user\" where [^`]*",
            "update \"user\" set \"role\" = 'owner' where [^`]*",
            "update \"user\" set \"email\" = [^`]*",
        )) {
            assertThat(Regex(sql).containsMatchIn(Docs.ownerSignIn)).describedAs(sql).isTrue()
        }
    }
}

/** vercel.json's top-level rewrites, read the way src/hosts.ts reads them. */
object VercelRewrites {
    data class Rule(val source: String, val destination: String, val has: List<String>, val missing: List<String>)

    fun read(): List<Rule> {
        val root = com.gahyki.theweb.json.StrictJson.parse(java.nio.file.Files.readString(com.gahyki.theweb.support.Repo.root.resolve("vercel.json")))
            as com.gahyki.theweb.json.JsonObject
        val rewrites = root["rewrites"] as com.gahyki.theweb.json.JsonArray
        fun text(value: com.gahyki.theweb.json.JsonValue?) = (value as com.gahyki.theweb.json.JsonString).value
        fun hosts(value: com.gahyki.theweb.json.JsonValue?) = (value as? com.gahyki.theweb.json.JsonArray)?.items.orEmpty().map { condition ->
            val fields = condition as com.gahyki.theweb.json.JsonObject
            check(text(fields["type"]) == "host")
            text((fields["value"] as com.gahyki.theweb.json.JsonObject)["eq"])
        }
        return rewrites.items.map { item ->
            val rule = item as com.gahyki.theweb.json.JsonObject
            val destination = when (val value = rule["destination"]) {
                is com.gahyki.theweb.json.JsonObject -> "service:" + text(value["service"])
                else -> text(value)
            }
            Rule(text(rule["source"]), destination, hosts(rule["has"]), hosts(rule["missing"]))
        }
    }

    /**
     * src/hosts.ts's vercelSource: the whole path, case-sensitive; only `[\\w/-]` text and `(...)` or
     * `:name(...)` groups with nothing after them, anything else refused.
     */
    fun source(source: String): Regex {
        var outside = source
        val group = Regex("\\([^()]*\\)")
        while (group.containsMatchIn(outside)) outside = group.replaceFirst(outside, "\u0000")
        require(Regex("(?:[\\w/-]|(?::\\w+)?\u0000)*").matches(outside)) { "Unsupported vercel.json source: $source" }
        return Regex(source.replace(Regex(":(\\w+)\\("), "(?<\$1>"))
    }
}
