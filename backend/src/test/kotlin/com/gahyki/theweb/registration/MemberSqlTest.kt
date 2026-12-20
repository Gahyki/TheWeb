package com.gahyki.theweb.registration

import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.support.Repo
import com.gahyki.theweb.support.TestDatabase
import com.gahyki.theweb.support.TestEnv
import com.gahyki.theweb.support.WithOpenBudgets
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestInstance
import java.nio.file.Files

/** The docs' SQL for members works on accounts registration made, for an email typed with capitals. */
@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class MemberSqlTest {
    private val database = TestDatabase.fresh()
    private val harness = RegistrationHarness(database, WithOpenBudgets::class.java)
    private val docs = Files.readString(Repo.root.resolve("docs/owner-sign-in.md"))

    @AfterAll
    fun stop() {
        harness.close()
        database.close()
    }

    private fun sql(pattern: String): String = Regex(pattern).find(docs)?.value ?: error("the docs' SQL is missing: $pattern")

    private fun run(sql: String, email: String): Int = database.jdbc.sql(sql.replace("someone@example.com", email)).update()

    private fun count(table: String, userId: String): Int =
        database.jdbc.sql("""select count(*) from "$table" where "userId" = ?""").param(userId).query(Int::class.java).single()

    @Test
    fun `the docs' SQL shows a registered account's role, signs it out, then removes it with its rows`() {
        val signOut = sql("""delete from "session" where [^`]*""")
        val remove = sql("""delete from "user" where [^`]*""")
        val role = sql("""select "role" from "user" where [^`]*""")
        for ((email, typed, accountRole) in listOf(
            Triple(MEMBER_EMAIL, "Member@Example.com", Role.MEMBER),
            Triple("premium@example.com", "Premium@Example.com", Role.PREMIUM),
        )) {
            harness.register(email, role = accountRole)
            val id = database.jdbc.sql("""select "id" from "user" where "email" = ?""").param(email).query(String::class.java).single()
            harness.fixtures.session(id)
            val ownerSession = harness.fixtures.session(harness.owner.id)
            assertThat(database.jdbc.sql(role.replace("someone@example.com", typed)).query(String::class.java).list()).containsExactly(accountRole.wire)
            assertThat(run(signOut, TestEnv.OWNER_EMAIL)).isZero()
            assertThat(run(signOut, typed)).isEqualTo(1)
            assertThat(count("session", id)).isZero()
            assertThat(run(remove, TestEnv.OWNER_EMAIL)).isZero()
            assertThat(run(remove, typed)).isEqualTo(1)
            for (table in listOf("session", "account", "twoFactor")) assertThat(count(table, id)).`as`(table).isZero()
            assertThat(database.jdbc.sql("""select count(*) from "session" where "token" = ?""").param(ownerSession).query(Int::class.java).single()).isEqualTo(1)
        }
    }

    @Test
    fun `a member's own deletion leaves nothing for the docs' SQL to remove, and the owner's rows stay`() {
        val remove = sql("""delete from "user" where [^`]*""")
        val role = sql("""select "role" from "user" where [^`]*""")
        for ((email, accountRole) in listOf("self-delete@example.com" to Role.MEMBER, "self-delete-premium@example.com" to Role.PREMIUM)) {
            harness.register(email, role = accountRole)
            val id = database.jdbc.sql("""select "id" from "user" where "email" = ?""").param(email).query(String::class.java).single()
            val cookie = harness.fixtures.sessionCookie(harness.fixtures.session(id, createdAt = harness.clock.instant()))
            harness.fixtures.session(id, createdAt = harness.clock.instant())
            val ownerSession = harness.fixtures.session(harness.owner.id, createdAt = harness.clock.instant())
            assertThat(harness.post("/account/delete", mapOf("confirm" to "delete"), cookie = cookie).status).isEqualTo(200)
            assertThat(database.jdbc.sql(role.replace("someone@example.com", email)).query(String::class.java).list()).isEmpty()
            assertThat(run(remove, email)).isZero()
            for (table in listOf("session", "account", "twoFactor")) assertThat(count(table, id)).`as`(table).isZero()
            assertThat(database.jdbc.sql("""select count(*) from "session" where "token" = ?""").param(ownerSession).query(Int::class.java).single()).isEqualTo(1)
        }
    }
}
