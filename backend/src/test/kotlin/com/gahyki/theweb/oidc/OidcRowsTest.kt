package com.gahyki.theweb.oidc

import com.gahyki.theweb.crypto.RandomText
import com.gahyki.theweb.db.Db
import com.gahyki.theweb.db.Ids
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

    private fun signedIn(email: String = "person-${++people}@example.com"): SignedIn {
        val person = fixtures.person(email)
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
        val start = CountDownLatch(1)
        val pool = Executors.newFixedThreadPool(4)
        try {
            val results = (1..4).map { pool.submit(Callable { start.await(); refresh(t0.refreshToken, who) }) }
            start.countDown()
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
