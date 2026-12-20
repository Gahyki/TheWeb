package com.gahyki.theweb.oidc

import com.gahyki.theweb.account.DeletedAccount
import com.gahyki.theweb.account.OwnAccountRows
import com.gahyki.theweb.cli.OwnerStore
import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.crypto.RandomText
import com.gahyki.theweb.db.Db
import com.gahyki.theweb.db.Ids
import com.gahyki.theweb.db.Pools
import com.gahyki.theweb.db.RefusingDataSource
import com.gahyki.theweb.support.Fixtures
import com.gahyki.theweb.support.LogCapture
import com.gahyki.theweb.support.MutableClock
import com.gahyki.theweb.support.Repo
import com.gahyki.theweb.support.TestDatabase
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestInstance
import org.springframework.jdbc.core.simple.JdbcClient
import org.springframework.jdbc.datasource.DataSourceTransactionManager
import org.springframework.transaction.TransactionDefinition
import org.springframework.transaction.support.TransactionTemplate
import java.nio.file.Files
import java.security.SecureRandom
import java.time.Duration
import java.time.Instant
import java.time.temporal.ChronoUnit
import java.util.concurrent.Callable
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import javax.sql.DataSource

@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class OidcRowsTest {
    private val database = TestDatabase.fresh()
    private val fixtures = Fixtures(database.jdbc)
    private val clock = MutableClock()
    // Its first prune runs now, so a later call with a time ahead of the clock prunes nothing.
    private val rows = rowsOn(database.dataSource, clock).also { it.prune(clock.instant()) }
    private var people = 0

    @AfterAll
    fun drop() = database.close()

    private fun rowsOn(dataSource: DataSource, clock: MutableClock): OidcRows {
        val tx = TransactionTemplate(DataSourceTransactionManager(dataSource)).apply { isolationLevel = TransactionDefinition.ISOLATION_READ_COMMITTED }
        return OidcRows(Db(JdbcClient.create(dataSource), tx), Ids(RandomText()), SecureRandom(), clock)
    }

    private val now: Instant get() = clock.instant()

    private data class SignedIn(val userId: String, val sessionId: String, val expiresAt: Instant)

    private fun signedIn(email: String = "person-${++people}@example.com", role: String = Role.MEMBER.wire): SignedIn {
        val person = fixtures.person(email, role)
        val createdAt = now.minus(Duration.ofHours(1))
        val token = fixtures.session(person.id, true, createdAt, Duration.ofDays(1))
        val id = database.jdbc.sql("""select "id" from "session" where "token" = ?""").param(token).query(String::class.java).single()
        return SignedIn(person.id, id, createdAt.plus(Duration.ofDays(1)).truncatedTo(ChronoUnit.MILLIS))
    }

    private fun grant(who: SignedIn, clientId: String = "archive") =
        CodeGrant(clientId, "https://$clientId.example/api/auth/callback", "openid email", "nonce-$clientId", "challenge-$clientId", who.userId, who.sessionId)

    private fun redeem(code: String, who: SignedIn, clientId: String = "archive") = rows.redeemCode(code, clientId, now) { Admission(it, who.expiresAt) }

    private fun refresh(token: String, who: SignedIn, clientId: String = "archive") = rows.refresh(token, clientId, now) { Admission(it, who.expiresAt) }

    private fun issued(who: SignedIn, clientId: String = "archive"): IssuedTokens =
        (redeem(rows.createCode(grant(who, clientId), now), who, clientId) as Redeemed.Issued).tokens

    private fun rotated(token: String, who: SignedIn, clientId: String = "archive"): IssuedTokens = (refresh(token, who, clientId) as Refreshed.Rotated).tokens

    private fun familyOf(refreshToken: String): String =
        database.jdbc.sql("""select "familyId" from "oidcRefreshToken" where "tokenHash" = ?""").param(OidcRows.hash(OidcRows.REFRESH, refreshToken)).query(String::class.java).single()

    private data class Generation(val generation: Int, val used: Boolean, val revoked: Boolean, val parent: Int?)

    /** The family's refresh tokens by generation, each with its parent's generation. */
    private fun family(familyId: String): List<Generation> = database.jdbc.sql(
        """select t."generation", t."usedAt" is not null, t."revokedAt" is not null, p."generation"
           from "oidcRefreshToken" t left join "oidcRefreshToken" p on p."id" = t."parentId" where t."familyId" = ? order by t."generation"""",
    ).param(familyId).query { r, _ -> Generation(r.getInt(1), r.getBoolean(2), r.getBoolean(3), r.getObject(4) as Int?) }.list()

    private fun accessTokens(familyId: String): Int =
        database.jdbc.sql("""select count(*) from "oidcAccessToken" where "familyId" = ?""").param(familyId).query(Int::class.java).single()

    private fun count(table: String, sessionId: String): Int =
        database.jdbc.sql("""select count(*) from "$table" where "sessionId" = ?""").param(sessionId).query(Int::class.java).single()

    /** Every value in the three tables, as text. */
    private fun everyValue(): String = listOf("oidcCode", "oidcRefreshToken", "oidcAccessToken").joinToString("\n") { table ->
        database.jdbc.sql("""select t::text from "$table" t""").query(String::class.java).list().joinToString("\n")
    }

    /** A yes that waits, inside the grant's transaction, until `release` opens. */
    private fun <R> heldAdmit(who: SignedIn, arrived: CountDownLatch, release: CountDownLatch): (R) -> Admission<Unit> = {
        arrived.countDown()
        check(release.await(10, TimeUnit.SECONDS)) { "Never released." }
        Admission(Unit, who.expiresAt)
    }

    /** Until `count` other connections to this database wait on a lock, or `enough` holds; read on a connection of its own. */
    private fun untilWaiting(count: Int = 1, enough: () -> Boolean = { false }) {
        Pools.connect(database.parsed).use { connection ->
            connection.prepareStatement("""select count(*) from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'""").use { statement ->
                val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
                while (!enough() && statement.executeQuery().use { it.next(); it.getInt(1) } < count) {
                    check(System.nanoTime() < deadline) { "Fewer than $count waited on a lock." }
                    Thread.sleep(5)
                }
            }
        }
    }

    @Test
    fun `a code is stored hashed, used once by its own client, and its tokens are stored hashed too`() {
        val who = signedIn()
        val code = rows.createCode(grant(who), now)
        assertThat(code).matches(OidcRows.TOKEN.pattern)
        val stored = database.jdbc.sql("""select "codeHash", "expiresAt", "usedAt" from "oidcCode" where "sessionId" = ?""").param(who.sessionId)
            .query { r, _ -> Triple(r.getString(1), r.getTimestamp(2).toInstant(), r.getTimestamp(3)) }.single()
        assertThat(stored.first).isEqualTo(OidcRows.hash(OidcRows.CODE, code)).hasSize(43)
        assertThat(stored.second).isEqualTo(now.plusSeconds(60).truncatedTo(ChronoUnit.MILLIS))
        assertThat(stored.third).isNull()
        val first = redeem(code, who) as Redeemed.Issued
        assertThat(first.code.grant).isEqualTo(grant(who))
        assertThat(first.value).isEqualTo(first.code)
        val familyId = first.code.familyId
        assertThat(family(familyId)).containsExactly(Generation(0, false, false, null))
        assertThat(accessTokens(familyId)).isEqualTo(1)
        assertThat(database.jdbc.sql("""select "expiresAt" from "oidcRefreshToken" where "familyId" = ?""").param(familyId).query { r, _ -> r.getTimestamp(1).toInstant() }.single())
            .isEqualTo(who.expiresAt)
        val access = rows.accessToken(first.tokens.accessToken, now)!!
        assertThat(access).isEqualTo(AccessRow(familyId, "archive", "openid email", who.userId, who.sessionId, now.plusSeconds(600).truncatedTo(ChronoUnit.MILLIS)))
        val text = everyValue()
        for (secret in listOf(code, first.tokens.accessToken, first.tokens.refreshToken)) assertThat(text).doesNotContain(secret)
        assertThat(first.tokens.toString()).doesNotContain(first.tokens.accessToken)
        // A second use of the same code is a replay: what the first issued is revoked.
        assertThat(redeem(code, who)).isEqualTo(Redeemed.Replayed)
        assertThat(family(familyId)).containsExactly(Generation(0, false, true, null))
        assertThat(accessTokens(familyId)).isZero()
        assertThat(rows.accessToken(first.tokens.accessToken, now)).isNull()
        assertThat(refresh(first.tokens.refreshToken, who)).isEqualTo(Refreshed.Refused)
    }

    @Test
    fun `a code lives 60 s, a made-up one is unknown, and one the caller turns down is used up all the same`() {
        val who = signedIn()
        val code = rows.createCode(grant(who), now)
        assertThat(rows.redeemCode(code, "archive", now.plusSeconds(60)) { Admission(it, who.expiresAt) }).isEqualTo(Redeemed.Unknown)
        assertThat(redeem(OidcRows.TOKEN.pattern, who)).isEqualTo(Redeemed.Unknown)
        val refused = rows.createCode(grant(who), now)
        assertThat(rows.redeemCode<Unit>(refused, "archive", now) { null }).isEqualTo(Redeemed.NotAdmitted)
        assertThat(count("oidcRefreshToken", who.sessionId)).isZero()
        assertThat(redeem(refused, who)).isEqualTo(Redeemed.Replayed)
    }

    @Test
    fun `parallel exchanges of one code - exactly one issues, and the others are replays that revoke what it issued`() {
        val who = signedIn()
        val code = rows.createCode(grant(who), now)
        val start = CountDownLatch(1)
        val pool = Executors.newFixedThreadPool(4)
        try {
            val results = (1..4).map { pool.submit(Callable { start.await(); redeem(code, who) }) }
            start.countDown()
            val outcomes = results.map { it.get() }
            assertThat(outcomes.filterIsInstance<Redeemed.Issued<*>>()).hasSize(1)
            assertThat(outcomes.filter { it == Redeemed.Replayed }).hasSize(3)
            val familyId = outcomes.filterIsInstance<Redeemed.Issued<*>>().single().code.familyId
            assertThat(family(familyId)).containsExactly(Generation(0, false, true, null))
            assertThat(accessTokens(familyId)).isZero()
        } finally {
            pool.shutdownNow()
        }
    }

    @Test
    fun `D4 each refresh marks its token used and issues the next generation, with a new access token`() {
        val who = signedIn()
        val t0 = issued(who)
        val familyId = familyOf(t0.refreshToken)
        val rotated = refresh(t0.refreshToken, who) as Refreshed.Rotated
        assertThat(rotated.token.generation).isZero()
        assertThat(listOf(rotated.token.clientId, rotated.token.scope, rotated.token.userId, rotated.token.sessionId, rotated.token.familyId))
            .containsExactly("archive", "openid email", who.userId, who.sessionId, familyId)
        val t2 = rotated(rotated.tokens.refreshToken, who)
        assertThat(family(familyId)).containsExactly(Generation(0, true, false, null), Generation(1, true, false, 0), Generation(2, false, false, 1))
        assertThat(accessTokens(familyId)).isEqualTo(3)
        assertThat(rows.accessToken(t2.accessToken, now)!!.familyId).isEqualTo(familyId)
        assertThat(everyValue()).doesNotContain(t2.refreshToken).doesNotContain(t2.accessToken)
    }

    @Test
    fun `D4 a lost answer - a token whose newer tokens were never used gets a new one, and the next refresh works`() {
        val who = signedIn()
        val t0 = issued(who)
        val familyId = familyOf(t0.refreshToken)
        rotated(t0.refreshToken, who)
        val again = rotated(t0.refreshToken, who)
        assertThat(family(familyId)).containsExactly(Generation(0, true, false, null), Generation(1, false, false, 0), Generation(2, false, false, 0))
        val next = rotated(again.refreshToken, who)
        assertThat(family(familyId).map { it.revoked }).containsOnly(false)
        assertThat(rotated(next.refreshToken, who).refreshToken).matches(OidcRows.TOKEN.pattern)
    }

    @Test
    fun `D4 true reuse - a token presented after a newer one was used revokes the whole family`() {
        val who = signedIn()
        val t0 = issued(who)
        val familyId = familyOf(t0.refreshToken)
        val t1 = rotated(t0.refreshToken, who)
        val t2 = rotated(t1.refreshToken, who)
        assertThat(refresh(t0.refreshToken, who)).isEqualTo(Refreshed.Reused)
        assertThat(family(familyId).map { it.revoked }).containsOnly(true).hasSize(3)
        assertThat(accessTokens(familyId)).isZero()
        assertThat(refresh(t2.refreshToken, who)).isEqualTo(Refreshed.Refused)
        assertThat(rows.accessToken(t2.accessToken, now)).isNull()
        // Presenting the middle one after the newest was used is reuse too.
        val u0 = issued(who)
        val u1 = rotated(u0.refreshToken, who)
        val u2 = rotated(u1.refreshToken, who)
        rotated(u2.refreshToken, who)
        assertThat(refresh(u1.refreshToken, who)).isEqualTo(Refreshed.Reused)
    }

    @Test
    fun `parallel refreshes of one token each get their own generation, one after another`() {
        val who = signedIn()
        val t0 = issued(who)
        val familyId = familyOf(t0.refreshToken)
        val arrived = CountDownLatch(4)
        val release = CountDownLatch(1)
        val pool = Executors.newFixedThreadPool(4)
        try {
            val results = (1..4).map { pool.submit(Callable { rows.refresh(t0.refreshToken, "archive", now, heldAdmit<RefreshRow>(who, arrived, release)) }) }
            // The first holds the family while the others wait for it; without the lock all four would read it at once.
            untilWaiting { arrived.count == 0L }
            release.countDown()
            assertThat(results.map { it.get() }).allMatch { it is Refreshed.Rotated<*> }
        } finally {
            pool.shutdownNow()
        }
        assertThat(family(familyId).map { it.generation }).containsExactly(0, 1, 2, 3, 4)
        assertThat(family(familyId).drop(1).map { it.parent }).containsOnly(0)
    }

    @Test
    fun `a refresh token ends with its session, and one the caller turns down changes nothing`() {
        val who = signedIn()
        val t0 = issued(who)
        val familyId = familyOf(t0.refreshToken)
        assertThat(rows.refresh<Unit>(t0.refreshToken, "archive", now) { null }).isEqualTo(Refreshed.NotAdmitted)
        assertThat(family(familyId)).containsExactly(Generation(0, false, false, null))
        assertThat(rows.refresh(t0.refreshToken, "archive", who.expiresAt.plusMillis(1)) { Admission(it, who.expiresAt) }).isEqualTo(Refreshed.Refused)
        assertThat(family(familyId)).containsExactly(Generation(0, false, false, null))
        // Good through its last millisecond, as the session is.
        assertThat(rows.refresh(t0.refreshToken, "archive", who.expiresAt) { Admission(it, who.expiresAt) }).isInstanceOf(Refreshed.Rotated::class.java)
        assertThat(refresh(t0.refreshToken, who)).isInstanceOf(Refreshed.Rotated::class.java)
        assertThat(refresh("not-a-token", who)).isEqualTo(Refreshed.Refused)
    }

    @Test
    fun `two clients can't use, replay or revoke each other's codes and tokens, and trying changes nothing`() {
        val who = signedIn()
        val code = rows.createCode(grant(who), now)
        assertThat(redeem(code, who, "notes")).isEqualTo(Redeemed.Unknown)
        val first = redeem(code, who) as Redeemed.Issued
        val familyId = first.code.familyId
        assertThat(redeem(code, who, "notes")).isEqualTo(Redeemed.Unknown)
        assertThat(family(familyId)).containsExactly(Generation(0, false, false, null))
        val tokens = first.tokens
        assertThat(refresh(tokens.refreshToken, who, "notes")).isEqualTo(Refreshed.Refused)
        assertThat(rows.revoke(tokens.refreshToken, "notes", now)).isEqualTo(Revoked.OTHER_CLIENT)
        assertThat(rows.revoke(tokens.accessToken, "notes", now)).isEqualTo(Revoked.OTHER_CLIENT)
        assertThat(family(familyId)).containsExactly(Generation(0, false, false, null))
        assertThat(accessTokens(familyId)).isEqualTo(1)
        val next = rotated(tokens.refreshToken, who)
        // A notes family for the same session stays apart from archive's.
        val notes = issued(who, "notes")
        assertThat(rows.revoke(next.refreshToken, "archive", now)).isEqualTo(Revoked.FAMILY)
        assertThat(refresh(notes.refreshToken, who, "notes")).isInstanceOf(Refreshed.Rotated::class.java)
        assertThat(rows.accessToken(notes.accessToken, now)!!.clientId).isEqualTo("notes")
    }

    @Test
    fun `revoking a refresh or an access token ends its whole family, and an unknown token changes nothing`() {
        val who = signedIn()
        val t0 = issued(who)
        val t1 = rotated(t0.refreshToken, who)
        val familyId = familyOf(t0.refreshToken)
        val other = issued(who)
        assertThat(rows.revoke(t0.refreshToken, "archive", now)).isEqualTo(Revoked.FAMILY)
        assertThat(family(familyId).map { it.revoked }).containsOnly(true).hasSize(2)
        assertThat(accessTokens(familyId)).isZero()
        assertThat(refresh(t1.refreshToken, who)).isEqualTo(Refreshed.Refused)
        assertThat(rows.revoke(t1.refreshToken, "archive", now)).isEqualTo(Revoked.FAMILY)
        assertThat(rows.accessToken(other.accessToken, now)).isNotNull()
        assertThat(rows.revoke(other.accessToken, "archive", now)).isEqualTo(Revoked.FAMILY)
        assertThat(family(familyOf(other.refreshToken)).map { it.revoked }).containsOnly(true)
        assertThat(rows.revoke(OidcRows.TOKEN.pattern, "archive", now)).isEqualTo(Revoked.UNKNOWN)
    }

    @Test
    fun `an access token lives 600 s and is read without a client`() {
        val who = signedIn()
        val tokens = issued(who)
        assertThat(rows.accessToken(tokens.accessToken, now.plusSeconds(599))).isNotNull()
        assertThat(rows.accessToken(tokens.accessToken, now.plusSeconds(600))).isNull()
        assertThat(rows.accessToken(tokens.refreshToken, now)).isNull()
        assertThat(rows.accessToken("x", now)).isNull()
    }

    @Test
    fun `a revoke that lands during a refresh also revokes the token that refresh issues`() {
        val who = signedIn()
        val t0 = issued(who)
        val arrived = CountDownLatch(1)
        val release = CountDownLatch(1)
        val pool = Executors.newFixedThreadPool(2)
        try {
            val refreshing = pool.submit(Callable { rows.refresh(t0.refreshToken, "archive", now, heldAdmit<RefreshRow>(who, arrived, release)) })
            check(arrived.await(10, TimeUnit.SECONDS))
            val revoking = pool.submit(Callable { rows.revoke(t0.refreshToken, "archive", now) })
            untilWaiting()
            release.countDown()
            val issued = (refreshing.get() as Refreshed.Rotated).tokens
            assertThat(revoking.get()).isEqualTo(Revoked.FAMILY)
            assertThat(refresh(issued.refreshToken, who)).isEqualTo(Refreshed.Refused)
            assertThat(rows.accessToken(issued.accessToken, now)).isNull()
            assertThat(family(familyOf(t0.refreshToken)).map { it.revoked }).containsOnly(true).hasSize(2)
        } finally {
            pool.shutdownNow()
        }
    }

    @Test
    fun `D5 a sign-out or the docs' removals during a refresh or a code exchange wait for it, then delete what it issued`() {
        val tables = listOf("oidcCode", "oidcRefreshToken", "oidcAccessToken")
        val docs = Files.readString(Repo.root.resolve("docs/owner-sign-in.md"))
        val deletes = mapOf<String, (SignedIn) -> String>(
            "sign-out" to { who -> """delete from "session" where "id" = '${who.sessionId}'""" },
            "member sign-out" to { _ -> Regex("delete from \"session\" where [^`]*").find(docs)!!.value },
            "member removal" to { _ -> Regex("delete from \"user\" where [^`]*").find(docs)!!.value },
        )
        for ((name, delete) in deletes) {
            for (kind in listOf("refresh", "code exchange")) {
                val case = "$name during a $kind"
                val who = signedIn("someone@example.com")
                val arrived = CountDownLatch(1)
                val release = CountDownLatch(1)
                val work: () -> Any = when (kind) {
                    "refresh" -> issued(who).refreshToken.let { token -> { rows.refresh(token, "archive", now, heldAdmit<RefreshRow>(who, arrived, release)) } }
                    else -> rows.createCode(grant(who), now).let { code -> { rows.redeemCode(code, "archive", now, heldAdmit<CodeRow>(who, arrived, release)) } }
                }
                val pool = Executors.newFixedThreadPool(2)
                try {
                    val granting = pool.submit(Callable { work() })
                    check(arrived.await(10, TimeUnit.SECONDS))
                    val deleting = pool.submit(Callable { database.jdbc.sql(delete(who)).update() })
                    untilWaiting()
                    release.countDown()
                    assertThat(granting.get()).`as`(case).isInstanceOfAny(Refreshed.Rotated::class.java, Redeemed.Issued::class.java)
                    assertThat(deleting.get()).`as`(case).isEqualTo(1)
                } finally {
                    pool.shutdownNow()
                }
                assertThat(tables.map { count(it, who.sessionId) }).`as`(case).containsOnly(0)
                database.jdbc.sql("""delete from "user" where "email" = 'someone@example.com'""").update()
            }
        }
    }

    @Test
    fun `D5 a grant or a revoke takes the user's row, then the session's, as a delete does, so one that starts mid-delete waits and finds nothing`() {
        for (table in listOf("user", "session")) {
            for (kind in listOf("refresh", "code exchange", "revoke")) {
                val case = "$kind during a delete of the $table"
                val who = signedIn()
                val work: () -> Any = when (kind) {
                    "refresh" -> issued(who).refreshToken.let { token -> { refresh(token, who) } }
                    "revoke" -> issued(who).refreshToken.let { token -> { rows.revoke(token, "archive", now) } }
                    else -> rows.createCode(grant(who), now).let { code -> { redeem(code, who) } }
                }
                val id = if (table == "user") who.userId else who.sessionId
                Pools.connect(database.parsed).use { deleting ->
                    deleting.autoCommit = false
                    deleting.prepareStatement("""select 1 from "$table" where "id" = ? for update""").use { it.setString(1, id); it.executeQuery().close() }
                    val pool = Executors.newFixedThreadPool(1)
                    try {
                        val working = pool.submit(Callable { work() })
                        untilWaiting()
                        // Its cascade reaches rows that one already holding them would never let go of.
                        deleting.prepareStatement("""delete from "$table" where "id" = ?""").use { it.setString(1, id); assertThat(it.executeUpdate()).`as`(case).isEqualTo(1) }
                        deleting.commit()
                        assertThat(working.get()).`as`(case).isIn(Refreshed.Refused, Redeemed.Unknown, Revoked.UNKNOWN)
                    } finally {
                        pool.shutdownNow()
                    }
                }
            }
        }
    }

    @Test
    fun `D5 the owner reset takes the user's row before the sessions, so a grant or a revoke that starts mid-reset waits and finds nothing`() {
        val tables = listOf("oidcCode", "oidcRefreshToken", "oidcAccessToken")
        val store = OwnerStore(Db(database.jdbc, TransactionTemplate(DataSourceTransactionManager(database.dataSource))))
        for (kind in listOf("refresh", "code exchange", "revoke")) {
            val who = signedIn(role = Role.OWNER.wire)
            val work: () -> Any = when (kind) {
                "refresh" -> issued(who).refreshToken.let { token -> { refresh(token, who) } }
                "revoke" -> issued(who).refreshToken.let { token -> { rows.revoke(token, "archive", now) } }
                else -> rows.createCode(grant(who), now).let { code -> { redeem(code, who) } }
            }
            Pools.connect(database.parsed).use { holding ->
                holding.autoCommit = false
                // The reset waits at the owner's password row, partway through its delete, until this lets go.
                holding.prepareStatement("""select 1 from "account" where "userId" = ? for update""").use { it.setString(1, who.userId); it.executeQuery().close() }
                val pool = Executors.newFixedThreadPool(2)
                try {
                    val resetting = pool.submit(Callable { store.replaceOwner(who.userId, "new-owner@example.com", "hash", now) })
                    untilWaiting()
                    val working = pool.submit(Callable { work() })
                    untilWaiting(2)
                    holding.commit()
                    val newOwner = resetting.get()
                    assertThat(working.get()).`as`(kind).isIn(Refreshed.Refused, Redeemed.Unknown, Revoked.UNKNOWN)
                    database.jdbc.sql("""delete from "user" where "id" = ?""").param(newOwner).update()
                } finally {
                    pool.shutdownNow()
                }
            }
            assertThat(tables.map { count(it, who.sessionId) }).`as`(kind).containsOnly(0)
        }
    }

    @Test
    fun `D5 an account deleting itself in Settings waits for a grant under way, and takes the user's row before the sessions, so a grant or a revoke that starts mid-delete waits and finds nothing`() {
        val tables = listOf("oidcCode", "oidcRefreshToken", "oidcAccessToken")
        val own = OwnAccountRows(Db(database.jdbc, TransactionTemplate(DataSourceTransactionManager(database.dataSource))))
        for (kind in listOf("refresh", "code exchange")) {
            val who = signedIn()
            val arrived = CountDownLatch(1)
            val release = CountDownLatch(1)
            val work: () -> Any = when (kind) {
                "refresh" -> issued(who).refreshToken.let { token -> { rows.refresh(token, "archive", now, heldAdmit<RefreshRow>(who, arrived, release)) } }
                else -> rows.createCode(grant(who), now).let { code -> { rows.redeemCode(code, "archive", now, heldAdmit<CodeRow>(who, arrived, release)) } }
            }
            val pool = Executors.newFixedThreadPool(2)
            try {
                val granting = pool.submit(Callable { work() })
                check(arrived.await(10, TimeUnit.SECONDS))
                val deleting = pool.submit(Callable { own.delete(who.userId, who.sessionId) })
                untilWaiting()
                release.countDown()
                assertThat(granting.get()).`as`(kind).isInstanceOfAny(Refreshed.Rotated::class.java, Redeemed.Issued::class.java)
                assertThat(deleting.get()).`as`(kind).isEqualTo(DeletedAccount(Role.MEMBER))
            } finally {
                pool.shutdownNow()
            }
            assertThat(tables.map { count(it, who.sessionId) }).`as`(kind).containsOnly(0)
        }
        for (table in listOf("account", "session")) {
            for (kind in listOf("refresh", "code exchange", "revoke")) {
                val case = "$kind while the deletion waits at the $table row"
                val who = signedIn()
                val work: () -> Any = when (kind) {
                    "refresh" -> issued(who).refreshToken.let { token -> { refresh(token, who) } }
                    "revoke" -> issued(who).refreshToken.let { token -> { rows.revoke(token, "archive", now) } }
                    else -> rows.createCode(grant(who), now).let { code -> { redeem(code, who) } }
                }
                val (column, id) = if (table == "account") "userId" to who.userId else "id" to who.sessionId
                Pools.connect(database.parsed).use { holding ->
                    holding.autoCommit = false
                    // The deletion waits here, partway through its cascades, until this lets go. By then it must hold the user's row, which a grant takes first.
                    holding.prepareStatement("""select 1 from "$table" where "$column" = ? for update""").use { it.setString(1, id); it.executeQuery().close() }
                    val pool = Executors.newFixedThreadPool(2)
                    try {
                        val deleting = pool.submit(Callable { own.delete(who.userId, who.sessionId) })
                        untilWaiting()
                        val working = pool.submit(Callable { work() })
                        untilWaiting(2)
                        holding.commit()
                        assertThat(deleting.get()).`as`(case).isEqualTo(DeletedAccount(Role.MEMBER))
                        assertThat(working.get()).`as`(case).isIn(Refreshed.Refused, Redeemed.Unknown, Revoked.UNKNOWN)
                    } finally {
                        pool.shutdownNow()
                    }
                }
                assertThat(tables.map { count(it, who.sessionId) }).`as`(case).containsOnly(0)
            }
        }
    }

    @Test
    fun `D5 deleting the session or the user deletes its codes and tokens, and the docs' member removal still works`() {
        val tables = listOf("oidcCode", "oidcRefreshToken", "oidcAccessToken")
        val bySession = signedIn()
        issued(bySession)
        rows.createCode(grant(bySession), now)
        assertThat(tables.map { count(it, bySession.sessionId) }).containsExactly(2, 1, 1)
        database.jdbc.sql("""delete from "session" where "id" = ?""").param(bySession.sessionId).update()
        assertThat(tables.map { count(it, bySession.sessionId) }).containsOnly(0)
        val byUser = signedIn()
        issued(byUser)
        database.jdbc.sql("""delete from "user" where "id" = ?""").param(byUser.userId).update()
        assertThat(tables.map { count(it, byUser.sessionId) }).containsOnly(0)
        val docs = Files.readString(Repo.root.resolve("docs/owner-sign-in.md"))
        for (pattern in listOf("delete from \"session\" where [^`]*", "delete from \"user\" where [^`]*")) {
            val member = signedIn("someone@example.com")
            issued(member)
            rows.createCode(grant(member), now)
            val sql = Regex(pattern).find(docs)!!.value.replace("someone@example.com", "SOMEONE@EXAMPLE.COM")
            database.dataSource.connection.use { connection -> connection.createStatement().use { assertThat(it.executeUpdate(sql)).`as`(sql).isEqualTo(1) } }
            assertThat(tables.map { count(it, member.sessionId) }).`as`(sql).containsOnly(0)
            database.jdbc.sql("""delete from "user" where "email" = 'someone@example.com'""").update()
        }
    }

    @Test
    fun `a code, an exchange, a refresh and a revoke each prune on their own, once the minute since the last prune is over`() {
        val ownClock = MutableClock()
        val pruning = rowsOn(database.dataSource, ownClock)
        // Its clock never moves, so after this one prune it makes rows and prunes nothing.
        val seeding = rowsOn(database.dataSource, MutableClock()).also { it.prune(ownClock.instant()) }
        val who = signedIn()
        fun stale() = seeding.createCode(grant(who), ownClock.instant().minus(Duration.ofHours(2)))
        fun kept(code: String) =
            database.jdbc.sql("""select count(*) from "oidcCode" where "codeHash" = ?""").param(OidcRows.hash(OidcRows.CODE, code)).query(Int::class.java).single() == 1
        fun admit(row: Any) = Admission(row, who.expiresAt)
        fun seeded() = (seeding.redeemCode(seeding.createCode(grant(who), ownClock.instant()), "archive", ownClock.instant(), ::admit) as Redeemed.Issued).tokens
        val writes = listOf<Pair<String, () -> Unit>>(
            "createCode" to { pruning.createCode(grant(who), ownClock.instant()) },
            "redeemCode" to { pruning.redeemCode(seeding.createCode(grant(who), ownClock.instant()), "archive", ownClock.instant(), ::admit) as Redeemed.Issued },
            "refresh" to { pruning.refresh(seeded().refreshToken, "archive", ownClock.instant(), ::admit) as Refreshed.Rotated },
            "revoke" to { assertThat(pruning.revoke(seeded().accessToken, "archive", ownClock.instant())).isEqualTo(Revoked.FAMILY) },
        )
        for ((name, write) in writes) {
            val old = stale()
            assertThat(kept(old)).`as`(name).isTrue()
            write()
            assertThat(kept(old)).`as`(name).isFalse()
            ownClock.advance(Duration.ofSeconds(60))
        }
    }

    @Test
    fun `a used code outlives its 60 s by an hour, so a second use after a prune still revokes what the first issued`() {
        val ownClock = MutableClock()
        val pruning = rowsOn(database.dataSource, ownClock)
        val who = signedIn()
        val at = ownClock.instant()
        val code = pruning.createCode(grant(who), at)
        val tokens = (pruning.redeemCode(code, "archive", at) { Admission(it, who.expiresAt) } as Redeemed.Issued).tokens
        pruning.createCode(grant(who), at.minus(Duration.ofHours(2)))
        ownClock.advance(Duration.ofMinutes(5))
        pruning.prune(ownClock.instant())
        // The prune ran: the long-gone code went, the used one stayed.
        assertThat(count("oidcCode", who.sessionId)).isEqualTo(1)
        assertThat(pruning.redeemCode(code, "archive", ownClock.instant()) { Admission(it, who.expiresAt) }).isEqualTo(Redeemed.Replayed)
        assertThat(pruning.refresh(tokens.refreshToken, "archive", ownClock.instant()) { Admission(it, who.expiresAt) }).isEqualTo(Refreshed.Refused)
        assertThat(pruning.accessToken(tokens.accessToken, ownClock.instant())).isNull()
    }

    @Test
    fun `rows past their end are pruned at most once a minute, codes an hour later, never inside a transaction, and a failure only logs`() {
        val ownClock = MutableClock()
        val pruning = rowsOn(database.dataSource, ownClock)
        val who = signedIn()
        val at = ownClock.instant()
        val tokens = (pruning.redeemCode(pruning.createCode(grant(who), at), "archive", at) { Admission(it, who.expiresAt) } as Redeemed.Issued).tokens
        val waiting = pruning.createCode(grant(who), at)
        val tables = listOf("oidcCode", "oidcRefreshToken", "oidcAccessToken")
        assertThat(tables.map { count(it, who.sessionId) }).containsExactly(2, 1, 1)
        // An hour and a minute on: the access token and the codes are past their end, the codes by an hour.
        ownClock.advance(Duration.ofMinutes(61).plusSeconds(1))
        val db = Db(database.jdbc, TransactionTemplate(DataSourceTransactionManager(database.dataSource)))
        db.inTransaction { pruning.prune(ownClock.instant()) }
        assertThat(tables.map { count(it, who.sessionId) }).containsExactly(2, 1, 1)
        pruning.prune(ownClock.instant())
        assertThat(tables.map { count(it, who.sessionId) }).containsExactly(0, 1, 0)
        assertThat(pruning.redeemCode(waiting, "archive", ownClock.instant()) { Admission(it, who.expiresAt) }).isEqualTo(Redeemed.Unknown)
        // The next run waits a minute.
        pruning.createCode(grant(who), ownClock.instant().minus(Duration.ofHours(2)))
        ownClock.advance(Duration.ofSeconds(59))
        pruning.prune(ownClock.instant())
        assertThat(count("oidcCode", who.sessionId)).isEqualTo(1)
        ownClock.advance(Duration.ofSeconds(1))
        pruning.prune(ownClock.instant())
        assertThat(count("oidcCode", who.sessionId)).isZero()
        // Past the session's end, its refresh token goes too.
        ownClock.set(who.expiresAt.plusSeconds(1))
        pruning.prune(ownClock.instant())
        assertThat(count("oidcRefreshToken", who.sessionId)).isZero()
        assertThat(pruning.refresh(tokens.refreshToken, "archive", ownClock.instant()) { Admission(it, who.expiresAt) }).isEqualTo(Refreshed.Refused)
        LogCapture().use { logs ->
            rowsOn(RefusingDataSource(), MutableClock()).prune(Instant.now())
            assertThat(logs.errors).hasSize(1)
            assertThat(logs.errors.single()).startsWith("OpenID Connect prune failed.")
        }
    }
}
