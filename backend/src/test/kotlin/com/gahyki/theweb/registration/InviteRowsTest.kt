package com.gahyki.theweb.registration

import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.crypto.RandomText
import com.gahyki.theweb.db.Db
import com.gahyki.theweb.db.Ids
import com.gahyki.theweb.support.MutableClock
import com.gahyki.theweb.support.TestDatabase
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestInstance
import org.springframework.jdbc.core.simple.JdbcClient
import org.springframework.jdbc.datasource.DataSourceTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import java.time.Duration
import java.time.Instant

/** InviteRows against Better Auth's internal adapter: its consume, and its clean-up on find. */
@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class InviteRowsTest {
    private val database = TestDatabase.fresh()
    private val db = Db(JdbcClient.create(database.dataSource), TransactionTemplate(DataSourceTransactionManager(database.dataSource)))
    private val random = RandomText()
    private val clock = MutableClock()
    private val start: Instant = clock.instant()
    private val week = Duration.ofDays(7)

    @AfterAll
    fun drop() = database.close()

    @BeforeEach
    fun empty() {
        clock.set(start)
        database.jdbc.sql("""delete from "verification"""").update()
    }

    /** New rows each time, so the first find's clean-up is due. */
    private fun rows() = InviteRows(db, Ids(random), clock)

    private fun value(email: String) = InviteRecord(email, Role.MEMBER, clock.millis(), 0).serialize()

    private fun stored(): Set<String> =
        database.jdbc.sql("""select "identifier" from "verification"""").query { r, _ -> r.getString(1) }.list().toSet()

    private fun hashed(token: String) = InviteRecord.hashedIdentifier(token)

    @Test
    fun `consume deletes a row past its expiresAt and returns null, and returns one that ends at this very instant`() {
        val rows = rows()
        val ended = random.id()
        val endsNow = random.id()
        rows.insert(ended, value("ended@example.com"), start.minusMillis(1))
        rows.insert(endsNow, value("ends-now@example.com"), start)
        assertThat(rows.consume(ended)).isNull()
        assertThat(rows.consume(endsNow)?.value).isEqualTo(value("ends-now@example.com"))
        assertThat(stored()).isEmpty()
    }

    @Test
    fun `consume takes the newest row and deletes the older ones under its identifier, and no other invite`() {
        val rows = rows()
        val token = random.id()
        val other = random.id()
        rows.insert(token, value("older@example.com"), start.plus(week))
        clock.advance(Duration.ofMillis(1))
        rows.insert(token, value("newer@example.com"), start.plus(week))
        rows.insert(other, value("other@example.com"), start.plus(week))
        assertThat(rows.consume(token)?.value?.let(InviteRecord::parse)?.email).isEqualTo("newer@example.com")
        assertThat(stored()).containsExactly(hashed(other))
        assertThat(rows.find(token)).isNull()
    }

    @Test
    fun `every expired row is pruned at most once a minute, and in between a find deletes only the expired rows of what it found`() {
        val rows = rows()
        val first = random.id()
        val second = random.id()
        val live = random.id()
        // The first find prunes, so the next prune is a minute away.
        assertThat(rows.find(live)).isNull()
        rows.insert(first, value("first@example.com"), start.plusSeconds(1))
        rows.insert(second, value("second@example.com"), start.plusSeconds(1))
        rows.insert(live, value("live@example.com"), start.plus(week))

        clock.set(start.plusSeconds(2))
        assertThat(rows.find(live)?.value).isEqualTo(InviteRecord("live@example.com", Role.MEMBER, start.toEpochMilli(), 0).serialize())
        assertThat(stored()).containsExactlyInAnyOrder(hashed(first), hashed(second), hashed(live))
        assertThat(rows.find(first)?.expiresAt).isEqualTo(start.plusSeconds(1))
        assertThat(stored()).containsExactlyInAnyOrder(hashed(second), hashed(live))

        clock.set(start.plusSeconds(60).minusMillis(1))
        rows.find(live)
        assertThat(stored()).containsExactlyInAnyOrder(hashed(second), hashed(live))
        clock.set(start.plusSeconds(60))
        rows.find(live)
        assertThat(stored()).containsExactly(hashed(live))
    }
}
