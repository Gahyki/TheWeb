package com.gahyki.theweb.registration

import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.crypto.RandomText
import com.gahyki.theweb.db.Db
import com.gahyki.theweb.db.Ids
import com.gahyki.theweb.invites.OpenInvite
import com.gahyki.theweb.invites.OwnerError
import com.gahyki.theweb.support.Fixtures
import com.gahyki.theweb.support.MutableClock
import com.gahyki.theweb.support.TestDatabase
import com.gahyki.theweb.support.TestEnv
import com.gahyki.theweb.validation.Email
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestInstance
import org.springframework.dao.DataIntegrityViolationException
import org.springframework.jdbc.core.simple.JdbcClient
import org.springframework.jdbc.datasource.DataSourceTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import java.sql.Timestamp
import java.time.Duration
import java.time.Instant
import java.util.Locale
import java.util.concurrent.Callable
import java.util.concurrent.Executors

private const val INVITED = "member@example.com"

@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class InviteStoreTest {
    private val database = TestDatabase.fresh()
    private val db = Db(JdbcClient.create(database.dataSource), TransactionTemplate(DataSourceTransactionManager(database.dataSource)))
    private val clock = MutableClock()
    private val random = RandomText()
    private val rows = InviteRows(db, Ids(random), clock)
    private val store = InviteStore(rows, AccountLookup(db), random)
    private val now: Instant = clock.instant()
    private val ttl = Duration.ofDays(7)

    init {
        Fixtures(database.jdbc).owner()
    }

    @AfterAll
    fun drop() = database.close()

    private fun values(): List<Pair<String, String>> =
        database.jdbc.sql("""select "identifier", "value" from "verification" order by "id"""").query { r, _ -> r.getString(1) to r.getString(2) }.list()

    private fun open(email: String): List<OpenInvite> = store.list(now).filter { it.email == email }

    @Test
    fun `an invite stores only the token's hash, and opens for 7 days`() {
        val created = store.create(TestEnv.OWNER_EMAIL, " ${INVITED.uppercase()} ", Role.MEMBER, now)
        assertThat(created.token).matches("[A-Za-z0-9]{32}")
        assertThat(created.email).isEqualTo(INVITED)
        assertThat(created.expiresAt).isEqualTo(now.plus(ttl))
        val stored = values().filter { InviteRecord.parse(it.second)?.email == INVITED }
        assertThat(stored.map { it.first }).containsExactly(InviteRecord.hashedIdentifier(created.token))
        assertThat(values().joinToString()).doesNotContain(created.token)
        assertThat(store.read(created.token, now.plus(ttl).minusMillis(1))?.record)
            .isEqualTo(InviteRecord(INVITED, Role.MEMBER, now.toEpochMilli(), 0))
        assertThat(store.read(created.token, now.plus(ttl))).isNull()
        assertThat(store.read("A".repeat(32), now)).isNull()
        store.cancel(INVITED, now)
    }

    @Test
    fun `the owner, a taken email, a non-email and an email sign-in refuses can't be invited, nor anyone as the owner`() {
        store.create(TestEnv.OWNER_EMAIL, "someone@example.com", Role.MEMBER, now)
        val before = values()
        assertThatThrownBy { store.create(TestEnv.OWNER_EMAIL, "someone@example.com", Role.OWNER, now) }
            .isInstanceOf(OwnerError::class.java).hasMessage("An invite is for a member or premium account; the owner can't be invited.")
        assertThat(values()).isEqualTo(before)
        store.cancel("someone@example.com", now)
        assertThatThrownBy { store.create(TestEnv.OWNER_EMAIL, TestEnv.OWNER_EMAIL, Role.MEMBER, now) }
            .hasMessage("That is the owner's email; the owner can't be invited.")
        assertThatThrownBy { store.create("someone@example.com", TestEnv.OWNER_EMAIL.uppercase(), Role.MEMBER, now) }
            .hasMessage("An account already exists for ${TestEnv.OWNER_EMAIL}.")
        for (email in listOf("not an email", "josé@example.com", "friend@example.c", "a!b@example.com", "")) {
            assertThatThrownBy { store.create(TestEnv.OWNER_EMAIL, email, Role.MEMBER, now) }.`as`(email).hasMessage("That is not an email address.")
        }
    }

    @Test
    fun `H6 a new invite takes only the new email rule, which refuses what zod lets through`() {
        for (email in listOf(
            "friend@ab-.example.com",
            "friend@${"a".repeat(64)}.example.com",
            "${"a".repeat(65)}@example.com",
            "friend@example.${"c".repeat(64)}",
            "${"a".repeat(64)}@${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.${"e".repeat(60)}.com",
        )) {
            assertThat(Email.isAccountEmail(email)).`as`("zod takes $email").isTrue()
            assertThatThrownBy { store.create(TestEnv.OWNER_EMAIL, email, Role.MEMBER, now) }.`as`(email).hasMessage("That is not an email address.")
        }
        assertThat(open("friend@ab-.example.com")).isEmpty()
    }

    @Test
    fun `an email is checked before it is lowercased, so the Kelvin sign is refused, not read as k`() {
        val kelvin = "\u212Aim@example.com"
        assertThat(kelvin.lowercase(Locale.ROOT)).isEqualTo("kim@example.com")
        assertThatThrownBy { store.create(TestEnv.OWNER_EMAIL, kelvin, Role.MEMBER, now) }.hasMessage("That is not an email address.")
        assertThat(open("kim@example.com")).isEmpty()
        assertThat(store.create(TestEnv.OWNER_EMAIL, " KIM@EXAMPLE.COM ", Role.MEMBER, now).email).isEqualTo("kim@example.com")
        store.cancel("kim@example.com", now)
    }

    @Test
    fun `an existing account's role decides the refusal`() {
        val fixtures = Fixtures(database.jdbc)
        fixtures.person("taken-member@example.com", Role.MEMBER.wire)
        fixtures.person("taken-premium@example.com", Role.PREMIUM.wire)
        assertThatThrownBy { store.create(TestEnv.OWNER_EMAIL, "taken-member@example.com", Role.MEMBER, now) }
            .hasMessage("An account already exists for taken-member@example.com; it is already a member account.")
        assertThatThrownBy { store.create(TestEnv.OWNER_EMAIL, "Taken-Member@Example.com", Role.PREMIUM, now) }.hasMessage(
            "An account already exists for taken-member@example.com; it is a member account. To make it a premium account, run npm run owner:role taken-member@example.com premium.",
        )
        assertThatThrownBy { store.create(TestEnv.OWNER_EMAIL, "taken-premium@example.com", Role.MEMBER, now) }.hasMessage(
            "An account already exists for taken-premium@example.com; it is a premium account. To make it a member account, run npm run owner:role taken-premium@example.com member.",
        )
        assertThat(open("taken-member@example.com") + open("taken-premium@example.com")).isEmpty()
    }

    @Test
    fun `a new invite for an email replaces its open one, role and all, cancel ends it, list shows open ones`() {
        val first = store.create(TestEnv.OWNER_EMAIL, "replace@example.com", Role.MEMBER, now)
        val second = store.create(TestEnv.OWNER_EMAIL, "replace@example.com", Role.PREMIUM, now.plusMillis(1))
        assertThat(first.role to first.replaced).isEqualTo(Role.MEMBER to false)
        assertThat(second.role to second.replaced).isEqualTo(Role.PREMIUM to true)
        assertThat(store.read(first.token, now.plusMillis(1))).isNull()
        assertThat(store.read(second.token, now.plusMillis(1))?.record?.role).isEqualTo(Role.PREMIUM)
        store.create(TestEnv.OWNER_EMAIL, "other@example.com", Role.MEMBER, now.plusMillis(2))
        val mine = setOf("replace@example.com", "other@example.com")
        assertThat(store.list(now.plusMillis(3)).filter { it.email in mine }.map { listOf(it.email, it.role, it.started, it.wrongCodes) })
            .containsExactly(listOf("replace@example.com", Role.PREMIUM, false, 0), listOf("other@example.com", Role.MEMBER, false, 0))
        assertThat(store.list(now.plusMillis(1).plus(ttl)).filter { it.email in mine }).containsExactly(
            OpenInvite("other@example.com", Role.MEMBER, now.plusMillis(2), now.plusMillis(2).plus(ttl), 0, false),
        )
        assertThat(store.cancel(" Replace@Example.com ", now.plusMillis(3))).isEqualTo(1)
        assertThat(store.read(second.token, now.plusMillis(3))).isNull()
        assertThat(store.cancel("other@example.com", now.plusMillis(3))).isEqualTo(1)
        assertThat(store.cancel("other@example.com", now.plusMillis(3))).isZero()
    }

    @Test
    fun `an invite is consumed once, however many requests race`() {
        val created = store.create(TestEnv.OWNER_EMAIL, "race@example.com", Role.MEMBER, now)
        val pool = Executors.newFixedThreadPool(5)
        try {
            val consumed = pool.invokeAll(List(5) { Callable { rows.consume(created.token) } }).map { it.get() }
            assertThat(consumed.count { it != null }).isEqualTo(1)
        } finally {
            pool.shutdown()
        }
        assertThat(store.read(created.token, now)).isNull()
    }

    @Test
    fun `list, replace and cancel see every open invite, past the 100 rows a read returned by default`() {
        val emails = List(101) { "many-$it@example.com" }
        for ((index, email) in emails.withIndex()) store.create(TestEnv.OWNER_EMAIL, email, Role.MEMBER, now.plusMillis(index.toLong()))
        try {
            assertThat(store.list(now.plusMillis(101)).filter { it.email.startsWith("many-") }.map { it.email }).isEqualTo(emails)
            val newest = emails.last()
            val replacement = store.create(TestEnv.OWNER_EMAIL, newest, Role.MEMBER, now.plusMillis(101))
            assertThat(replacement.replaced).isTrue()
            assertThat(store.cancel(newest, now.plusMillis(102))).isEqualTo(1)
            assertThat(store.read(replacement.token, now.plusMillis(102))).isNull()
        } finally {
            for (email in emails) store.cancel(email, now.plusMillis(102))
        }
    }

    @Test
    fun `an expired invite reads as none, and the first read prunes every expired row, as Better Auth's clean-up does`() {
        val created = store.create(TestEnv.OWNER_EMAIL, "pruned@example.com", Role.MEMBER, now)
        val other = store.create(TestEnv.OWNER_EMAIL, "pruned-too@example.com", Role.MEMBER, now)
        clock.set(now.plus(ttl).plusSeconds(1))
        try {
            assertThat(store.read(created.token, clock.instant())).isNull()
            assertThat(values().map { it.first }).doesNotContain(InviteRecord.hashedIdentifier(created.token), InviteRecord.hashedIdentifier(other.token))
        } finally {
            clock.set(now)
        }
    }

    @Test
    fun `a row under the plain identifier is still read and consumed, as Better Auth falls back to it`() {
        val token = random.id()
        val value = InviteRecord("plain@example.com", Role.MEMBER, now.toEpochMilli(), 0).serialize()
        database.jdbc.sql(
            """insert into "verification" ("id", "identifier", "value", "expiresAt", "createdAt", "updatedAt") values (?, ?, ?, ?, now(), now())""",
        ).params(random.id(), InviteRecord.plainIdentifier(token), value, Timestamp.from(now.plus(ttl))).update()
        assertThat(store.read(token, now)?.record?.email).isEqualTo("plain@example.com")
        assertThat(rows.consume(token)?.value).isEqualTo(value)
        assertThat(store.read(token, now)).isNull()
    }

    @Test
    fun `the owner has the owner role, a role is one of the three, and one left out is member`() {
        val insert = { id: String, role: String? ->
            database.jdbc.sql("""insert into "user" ("id", "name", "email", "emailVerified", "role") values (?, ?, ?, false, ?)""")
                .params(listOf(id, id, "$id@roles.example", role)).update()
        }
        assertThatThrownBy { insert("a", null) }.isInstanceOf(DataIntegrityViolationException::class.java).hasMessageContaining("not-null")
        assertThatThrownBy { insert("b", "admin") }.hasMessageContaining("user_role_check")
        assertThatThrownBy { insert("c", "owner") }.hasMessageContaining("user_one_owner_idx")
        insert("d", "member")
        insert("f", "premium")
        database.jdbc.sql("""insert into "user" ("id", "name", "email", "emailVerified") values ('e', 'e', 'e@roles.example', false)""").update()
        assertThat(database.jdbc.sql("""select "role" from "user" where "id" = 'e'""").query(String::class.java).single()).isEqualTo("member")
        assertThat(database.jdbc.sql("""select count(*) from "user" where "role" = 'owner'""").query(Int::class.java).single()).isEqualTo(1)
    }

    @Test
    fun `the store the CLI opens without Spring works`() {
        val book = InviteStore.open(db, clock)
        val created = book.create(TestEnv.OWNER_EMAIL, "cli@example.com", Role.PREMIUM, now)
        assertThat(book.list(now).filter { it.email == "cli@example.com" }.map { it.role }).containsExactly(Role.PREMIUM)
        assertThat(store.read(created.token, now)?.record?.role).isEqualTo(Role.PREMIUM)
        assertThat(book.cancel("cli@example.com", now)).isEqualTo(1)
    }
}
