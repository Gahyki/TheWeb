package com.gahyki.theweb.db

import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.config.AuthSettings
import com.gahyki.theweb.config.Logs
import com.gahyki.theweb.crypto.PasswordHash
import com.gahyki.theweb.crypto.RandomText
import com.gahyki.theweb.crypto.SecretBox
import com.gahyki.theweb.support.LogCapture
import com.gahyki.theweb.support.SecretScan
import com.gahyki.theweb.support.TestClock
import com.gahyki.theweb.support.TestDatabase
import com.gahyki.theweb.support.TestEnv
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestInstance
import org.springframework.jdbc.core.simple.JdbcClient
import org.springframework.jdbc.datasource.DataSourceTransactionManager
import org.springframework.transaction.support.TransactionTemplate

@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class AccountRowsTest {
    private val database = TestDatabase.fresh()
    private val db = Db(JdbcClient.create(database.dataSource), TransactionTemplate(DataSourceTransactionManager(database.dataSource)))
    private val rows = AccountRows(db, Ids(RandomText()))
    private val box = SecretBox(TestEnv.SECRET)

    @AfterAll
    fun drop() = database.close()

    @Test
    fun `rows are written in Better Auth's format`() {
        val hash = PasswordHash().hash("correct horse battery staple")
        val user = db.inTransaction {
            val user = rows.insertUser("member@example.com", Role.MEMBER.label, false, true, Role.MEMBER, TestClock.START)
            rows.insertCredentialAccount(user.id, hash, TestClock.START)
            rows.insertTwoFactor(user.id, box.encrypt("secret"), box.encrypt("[]"), true, 42)
            user
        }
        assertThat(user.id).matches("[A-Za-z0-9]{32}")
        val row = database.jdbc.sql("""select "name", "role", "emailVerified", "twoFactorEnabled", "createdAt" = "updatedAt" from "user" where "id" = ?""").param(user.id)
            .query { r, _ -> listOf(r.getString(1), r.getString(2), r.getBoolean(3), r.getBoolean(4), r.getBoolean(5)) }.single()
        assertThat(row).containsExactly("Member", "member", false, true, true)
        val account = database.jdbc.sql("""select "accountId", "providerId", "password" from "account" where "userId" = ?""").param(user.id)
            .query { r, _ -> listOf(r.getString(1), r.getString(2), r.getString(3)) }.single()
        assertThat(account).containsExactly(user.id, "credential", hash)
        val twoFactor = database.jdbc.sql("""select "verified", "failedVerificationCount", "lockedUntil", "lastAcceptedStep" from "twoFactor" where "userId" = ?""").param(user.id)
            .query { r, _ -> listOf(r.getBoolean(1), r.getInt(2), r.getObject(3), r.getLong(4)) }.single()
        assertThat(twoFactor).containsExactly(true, 0, null, 42L)
    }

    @Test
    fun `H27 failed inserts put no hash, ciphertext or email in logs or exception messages`() {
        val email = "h27-person@example.com"
        val hash = PasswordHash().hash("h27 password value")
        val secret = box.encrypt("h27-totp-secret-value")
        val codes = box.encrypt("[\"abcde-12345\"]")
        val existing = db.inTransaction { rows.insertUser("h27-existing@example.com", "Member", false, true, Role.MEMBER, TestClock.START) }
        val failures = ArrayList<Throwable>()
        LogCapture().use { logs ->
            for ((table, insert) in listOf<Pair<String, () -> Unit>>(
                "user" to { rows.insertUser(email, "Member", false, true, Role.MEMBER, TestClock.START) },
                "account" to { rows.insertCredentialAccount(existing.id, hash, TestClock.START) },
                "twoFactor" to { rows.insertTwoFactor(existing.id, secret, codes, true, 7) },
            )) {
                database.jdbc.sql("""alter table "$table" add constraint "h27_refuse" check (false) not valid""").update()
                try {
                    db.inTransaction(insert)
                    error("the insert into $table should have failed")
                } catch (error: org.springframework.dao.DataAccessException) {
                    failures.add(error)
                    Logs.failure("Registration failed.", error)
                } finally {
                    database.jdbc.sql("""alter table "$table" drop constraint "h27_refuse"""").update()
                }
            }
            assertThat(logs.count("Registration failed.")).isEqualTo(3)
            val messages = failures.flatMap { generateSequence(it) { e -> e.cause }.map { e -> e.toString() } } + logs.lines
            assertThat(messages.joinToString("\n")).contains("h27_refuse")
            assertThat(SecretScan.inLogs(messages, listOf(email, hash, secret, codes, "h27-existing@example.com"))).isEmpty()
        }
    }

    @Test
    fun `pgjdbc is told to keep row values out of its messages`() {
        val url = AuthSettings.parseDatabaseUrl("postgres://u:p@db.example.com/app?sslmode=require")
        assertThat(url.properties["logServerErrorDetail"]).isEqualTo("false")
        assertThat(Pools.pgDataSource(url, simpleQueries = false).getProperty("logServerErrorDetail")).isEqualTo("false")
    }
}
