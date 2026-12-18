package com.gahyki.theweb.registration

import com.gahyki.theweb.crypto.Base32Text
import com.gahyki.theweb.crypto.SecretBox
import com.gahyki.theweb.invites.OwnerError
import com.gahyki.theweb.registration.RegistrationHarness.Companion.codeOf
import com.gahyki.theweb.support.Answer
import com.gahyki.theweb.support.TestDatabase
import com.gahyki.theweb.support.TestEnv
import com.gahyki.theweb.support.TotpHelper
import com.gahyki.theweb.support.WithOpenBudgets
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assumptions.assumeFalse
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestInstance
import java.sql.Timestamp
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit

@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class RegistrationRacesTest {
    private val database = TestDatabase.fresh()
    private val harness = RegistrationHarness(database, WithOpenBudgets::class.java, WithHookedInviteRows::class.java)
    private val rows: HookedInviteRows = harness.app.bean()
    private val pool = Executors.newFixedThreadPool(8)

    @AfterAll
    fun stop() {
        pool.shutdownNow()
        harness.close()
        database.close()
    }

    @AfterEach
    fun unhook() {
        rows.afterOpenRead = null
        rows.inConsume = null
        rows.afterList = null
        rows.listEvery = false
        rows.busy = false
    }

    private fun now() = harness.clock.instant()

    private fun openFor(email: String) = harness.store.list(now()).count { it.email == email }

    private fun parallel(count: Int, request: () -> Answer): List<String> =
        pool.invokeAll(List(count) { Callable(request) }).map { codeOf(it.get(60, TimeUnit.SECONDS)) }

    @Test
    fun `an invite another request used first is 409 INVITE_BUSY on start and finish, and nothing changes`() {
        val token = harness.invite("busy@example.com").token
        val uri = harness.startSetup(token)
        val before = harness.stored()
        rows.busy = true
        assertThat(codeOf(harness.start(token))).isEqualTo("INVITE_BUSY")
        assertThat(codeOf(harness.finish(token, MEMBER_PASSWORD, harness.code(uri)))).isEqualTo("INVITE_BUSY")
        assertThat(codeOf(harness.finish(token, MEMBER_PASSWORD, harness.wrongCode(uri)))).isEqualTo("INVITE_BUSY")
        assertThat(harness.stored()).isEqualTo(before)
        rows.busy = false
        assertThat(harness.finish(token, MEMBER_PASSWORD, harness.code(uri)).status).isEqualTo(200)
    }

    @Test
    fun `a step that loses the invite's row to another transaction gets INVITE_BUSY from the database itself, and the invite stays open`() {
        for (step in listOf("start", "finish")) {
            val email = "lost-$step@example.com"
            val token = harness.invite(email).token
            val uri = harness.startSetup(token)
            val identifier = InviteRecord.hashedIdentifier(token)
            database.dataSource.connection.use { other ->
                other.autoCommit = false
                val (id, value, expiresAt) = other.prepareStatement("""select "id", "value", "expiresAt" from "verification" where "identifier" = ?""").use {
                    it.setString(1, identifier)
                    it.executeQuery().use { r -> r.next(); Triple(r.getString(1), r.getString(2), r.getTimestamp(3)) }
                }
                other.prepareStatement("""delete from "verification" where "id" = ?""").use { it.setString(1, id); it.executeUpdate() }
                val answer: Future<Answer> = pool.submit(Callable { if (step == "start") harness.start(token) else harness.finish(token, MEMBER_PASSWORD, harness.code(uri)) })
                waitForLockWait()
                other.prepareStatement("""insert into "verification" ("id", "identifier", "value", "expiresAt", "createdAt", "updatedAt") values (?, ?, ?, ?, ?, ?)""").use {
                    it.setString(1, harness.fixtures.random.id())
                    it.setString(2, identifier)
                    it.setString(3, value)
                    it.setTimestamp(4, expiresAt)
                    it.setTimestamp(5, Timestamp.from(now()))
                    it.setTimestamp(6, Timestamp.from(now()))
                    it.executeUpdate()
                }
                other.commit()
                assertThat(codeOf(answer.get(30, TimeUnit.SECONDS))).`as`(step).isEqualTo("INVITE_BUSY")
            }
            assertThat(harness.store.read(token, now())?.record?.wrongCodes).isZero()
            assertThat(harness.users(email)).isZero()
            assertThat(harness.finish(token, MEMBER_PASSWORD, harness.code(uri)).status).isEqualTo(200)
        }
    }

    private fun waitForLockWait() {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20)
        while (System.nanoTime() < deadline) {
            val waiting = database.jdbc.sql(
                """select count(*) from pg_stat_activity where "datname" = current_database() and "wait_event_type" = 'Lock'""",
            ).query(Int::class.java).single()
            if (waiting > 0) return
            Thread.sleep(20)
        }
        error("No request waited on the invite's row.")
    }

    @Test
    fun `a start that lands between a finish's first read and its transaction makes the finish check the key it stored`() {
        val token = harness.invite("racing-start@example.com").token
        val oldUri = harness.startSetup(token)
        val code = harness.code(oldUri)
        var newUri = ""
        rows.afterOpenRead = { newUri = harness.startSetup(token) }
        val raced = harness.finish(token, MEMBER_PASSWORD, code)
        assertThat(newUri).isNotEmpty()
        // Two keys share a current code about once in a million setups.
        assumeFalse((-1L..1L).any { harness.code(newUri, it) == code }, "the two keys shared a code")
        assertThat(codeOf(raced)).isEqualTo("INVALID_SETUP_CODE")
        assertThat(harness.finish(token, MEMBER_PASSWORD, harness.code(newUri)).status).isEqualTo(200)
        val secret = database.jdbc.sql(
            """select t."secret" from "twoFactor" t join "user" u on u."id" = t."userId" where u."email" = 'racing-start@example.com'""",
        ).query(String::class.java).single()
        assertThat(Base32Text.encode(SecretBox(TestEnv.SECRET).decrypt(secret).toByteArray()))
            .isEqualTo(TotpHelper.secretOf(newUri))
    }

    @Test
    fun `a wrong code keeps its count through a start that read the invite before it`() {
        val token = harness.invite("wrong-during-start@example.com").token
        val uri = harness.startSetup(token)
        rows.afterOpenRead = { assertThat(codeOf(harness.finish(token, MEMBER_PASSWORD, harness.wrongCode(uri)))).isEqualTo("INVALID_SETUP_CODE") }
        harness.startSetup(token)
        assertThat(rows.afterOpenRead == null).isTrue()
        assertThat(harness.store.read(token, now())?.record?.wrongCodes).isEqualTo(1)
    }

    @Test
    fun `an account another request made for the email first is INVALID_INVITE (H11), with nothing of this one kept`() {
        val email = "unique-race@example.com"
        val token = harness.invite(email).token
        val uri = harness.startSetup(token)
        val accounts = { database.jdbc.sql("""select count(*) from "account"""").query(Int::class.java).single() }
        val before = accounts()
        rows.inConsume = {
            // Another instance commits the same email between this one's checks and its write.
            database.jdbc.sql("""insert into "user" ("id", "name", "email", "emailVerified", "role") values ('other-instance', 'Member', ?, false, 'member')""")
                .param(email).update()
        }
        assertThat(codeOf(harness.finish(token, MEMBER_PASSWORD, harness.code(uri)))).isEqualTo("INVALID_INVITE")
        assertThat(database.jdbc.sql("""select "id" from "user" where "email" = ?""").param(email).query(String::class.java).list()).containsExactly("other-instance")
        assertThat(accounts()).isEqualTo(before)
        assertThat(database.jdbc.sql("""select count(*) from "twoFactor" where "userId" = 'other-instance'""").query(Int::class.java).single()).isZero()
    }

    @Test
    fun `cancel and replace end a link that is in use, and say so only when they did`() {
        val started = harness.invite("start-mid-cancel@example.com")
        rows.afterList = { assertThat(codeOf(harness.start(started.token))).isEqualTo("200") }
        assertThat(harness.store.cancel(started.email, now())).isEqualTo(1)
        assertThat(harness.store.read(started.token, now())).isNull()
        assertThat(codeOf(harness.check(started.token))).isEqualTo("INVALID_INVITE")

        val wrong = harness.invite("wrong-mid-cancel@example.com")
        val wrongUri = harness.startSetup(wrong.token)
        rows.afterList = { assertThat(codeOf(harness.finish(wrong.token, MEMBER_PASSWORD, harness.wrongCode(wrongUri)))).isEqualTo("INVALID_SETUP_CODE") }
        assertThat(harness.store.cancel(wrong.email, now())).isEqualTo(1)
        assertThat(codeOf(harness.finish(wrong.token, MEMBER_PASSWORD, harness.code(wrongUri)))).isEqualTo("INVALID_INVITE")

        val replaced = harness.invite("start-mid-replace@example.com")
        rows.afterList = { assertThat(codeOf(harness.start(replaced.token))).isEqualTo("200") }
        val replacement = harness.store.create(TestEnv.OWNER_EMAIL, replaced.email, replaced.role, now())
        assertThat(replacement.replaced).isTrue()
        assertThat(harness.store.read(replaced.token, now())).isNull()
        assertThat(harness.store.read(replacement.token, now())).isNotNull()
        assertThat(openFor(replaced.email)).isEqualTo(1)

        // A finish that wins leaves nothing to cancel, and cancel says so.
        val finished = harness.invite("finish-mid-cancel@example.com")
        val finishedUri = harness.startSetup(finished.token)
        rows.afterList = { assertThat(codeOf(harness.finish(finished.token, MEMBER_PASSWORD, harness.code(finishedUri)))).isEqualTo("200") }
        assertThat(harness.store.cancel(finished.email, now())).isZero()

        // Nor does one that wins a replace: the email now has an account, so no new link is made.
        val raced = harness.invite("finish-mid-replace@example.com")
        val racedUri = harness.startSetup(raced.token)
        rows.afterList = { assertThat(codeOf(harness.finish(raced.token, MEMBER_PASSWORD, harness.code(racedUri)))).isEqualTo("200") }
        assertThatThrownBy { harness.store.create(TestEnv.OWNER_EMAIL, raced.email, raced.role, now()) }
            .isInstanceOf(OwnerError::class.java).hasMessage("An account already exists for ${raced.email}; it is already a member account.")
        assertThat(openFor(raced.email)).isZero()

        // A link in use through every round makes cancel fail and say so, not claim it worked.
        val busy = harness.invite("busy-mid-cancel@example.com")
        rows.listEvery = true
        rows.afterList = { harness.start(busy.token) }
        assertThatThrownBy { harness.store.cancel(busy.email, now()) }
            .isInstanceOf(OwnerError::class.java).hasMessage("The invite for ${busy.email} is in use right now; run the command again.")
        rows.afterList = null
        assertThat(openFor(busy.email)).isEqualTo(1)
        assertThat(harness.store.cancel(busy.email, now())).isEqualTo(1)
    }

    @Test
    fun `of 5 finishes sent at once, exactly one registers`() {
        val email = "racing@example.com"
        val token = harness.invite(email).token
        val uri = harness.startSetup(token)
        val codes = parallel(5) { harness.finish(token, MEMBER_PASSWORD, harness.code(uri)) }
        assertThat(codes.count { it == "200" }).`as`(codes.toString()).isEqualTo(1)
        assertThat(codes).`as`(codes.toString()).allMatch { it in setOf("200", "INVITE_BUSY", "INVALID_INVITE") }
        assertThat(harness.users(email)).isEqualTo(1)
        assertThat(harness.store.read(token, now())).isNull()
    }

    @Test
    fun `wrong codes sent at once never lose a count - 4 are wrong, the 5th ends the invite`() {
        val email = "wrong-race@example.com"
        val token = harness.invite(email).token
        val uri = harness.startSetup(token)
        val codes = ArrayList<String>()
        var batch = 0
        while (batch < 10 && "TOO_MANY_SETUP_CODES" !in codes) {
            codes += parallel(3) { harness.finish(token, MEMBER_PASSWORD, harness.wrongCode(uri)) }
            harness.store.list(now()).firstOrNull { it.email == email }?.let { open ->
                assertThat(open.wrongCodes).`as`(codes.toString()).isEqualTo(codes.count { it == "INVALID_SETUP_CODE" })
            }
            batch++
        }
        assertThat(codes.count { it == "INVALID_SETUP_CODE" }).`as`(codes.toString()).isEqualTo(4)
        assertThat(codes.count { it == "TOO_MANY_SETUP_CODES" }).`as`(codes.toString()).isEqualTo(1)
        assertThat(codes).allMatch { it in setOf("INVALID_SETUP_CODE", "TOO_MANY_SETUP_CODES", "INVITE_BUSY", "INVALID_INVITE") }
        assertThat(harness.store.read(token, now())).isNull()
        assertThat(harness.users(email)).isZero()
    }
}
