package com.gahyki.theweb.db

import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.support.Repo
import com.gahyki.theweb.support.TestDatabase
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestInstance
import java.nio.file.Files
import java.sql.Connection
import java.sql.SQLException
import java.util.concurrent.CopyOnWriteArrayList

@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class MigrationsTest {
    private val databases = CopyOnWriteArrayList<TestDatabase>()
    private val files = Repo.migrations

    @AfterAll
    fun drop() = databases.forEach { it.close() }

    /** A database at the first `count` migrations, recorded the way db:migrate records them. */
    private fun migratedTo(count: Int): TestDatabase {
        val database = TestDatabase.fresh(count)
        databases.add(database)
        database.jdbc.sql(Migrator.LEDGER).update()
        for (migration in files.take(count)) database.jdbc.sql("""insert into "schemaMigration" ("name") values (?)""").param(migration.name).update()
        return database
    }

    private fun <T> connect(database: TestDatabase, work: (Connection) -> T): T = Pools.connect(database.parsed, simpleQueries = true).use(work)

    private fun ledger(database: TestDatabase) = database.jdbc.sql("""select "name" from "schemaMigration" order by "name"""").query(String::class.java).list()

    @Test
    fun `files are read in code-unit name order, the same as the bundled copy`() {
        assertThat(files.map { it.name }).containsExactly(
            "0001_better_auth.sql", "0002_auth_events.sql", "0003_user_role.sql", "0004_premium_role.sql", "0005_totp_last_step.sql",
            "0006_oidc.sql", "0007_user_names.sql",
        )
        assertThat(Migrations.bundled()).isEqualTo(files)
    }

    @Test
    fun `0005 is exactly the plan's`() {
        assertThat(Files.readString(Repo.root.resolve("db/migrations/0005_totp_last_step.sql"))).isEqualTo(
            "-- The last TOTP time step accepted for this account, so a code works once. Nullable: older code ignores it.\n" +
                "alter table \"twoFactor\" add column \"lastAcceptedStep\" bigint;\n",
        )
    }

    @Test
    fun `0006 adds three tables, changes no existing one, ties each row to its user and session with cascades, and has the plan's indexes, unique hashes and createdAt default`() {
        val database = TestDatabase.fresh(5).also { databases.add(it) }
        fun columns() = database.jdbc.sql(
            """select "table_name", "column_name", "data_type", "is_nullable", "column_default" from information_schema.columns where "table_schema" = 'public' order by 1, 2""",
        ).query { rows, _ -> (1..5).map { rows.getString(it) } }.list()
        val before = columns()
        database.migrate(listOf(files.single { it.name == "0006_oidc.sql" }))
        val after = columns()
        val oldTables = before.map { it[0] }.toSet()
        assertThat(after.filter { it[0] in oldTables }).isEqualTo(before)
        assertThat(after.map { it[0] }.toSet() - oldTables).containsExactlyInAnyOrder("oidcCode", "oidcRefreshToken", "oidcAccessToken")
        val links = database.jdbc.sql(
            """select conrelid::regclass::text, confrelid::regclass::text, confdeltype::text from pg_constraint where contype = 'f' and conrelid::regclass::text like '"oidc%'""",
        ).query { rows, _ -> Triple(rows.getString(1), rows.getString(2), rows.getString(3)) }.list()
        assertThat(links).containsExactlyInAnyOrder(
            Triple("\"oidcAccessToken\"", "session", "c"), Triple("\"oidcAccessToken\"", "\"user\"", "c"),
            Triple("\"oidcCode\"", "session", "c"), Triple("\"oidcCode\"", "\"user\"", "c"),
            Triple("\"oidcRefreshToken\"", "session", "c"), Triple("\"oidcRefreshToken\"", "\"user\"", "c"),
        )
        val tables = listOf("oidcCode", "oidcRefreshToken", "oidcAccessToken")
        val indexes = database.jdbc.sql("""select "indexname", "indexdef" from pg_indexes where "schemaname" = 'public' and "tablename" like 'oidc%'""")
            .query { rows, _ -> rows.getString(1) to rows.getString(2) }.list().toMap()
        fun index(table: String, column: String, name: String = "${table}_${column}_idx", kind: String = "INDEX") =
            name to """CREATE $kind "$name" ON public."$table" USING btree ("$column")"""
        val indexed = mapOf("oidcCode" to listOf("userId", "sessionId", "expiresAt")) +
            listOf("oidcRefreshToken", "oidcAccessToken").associateWith { listOf("familyId", "userId", "sessionId", "expiresAt") }
        val hashes = mapOf("oidcCode" to "codeHash", "oidcRefreshToken" to "tokenHash", "oidcAccessToken" to "tokenHash")
        assertThat(indexes).isEqualTo(
            indexed.flatMap { (table, columns) -> columns.map { index(table, it) } }.toMap() +
                hashes.map { (table, column) -> index(table, column, "${table}_${column}_key", "UNIQUE INDEX") } +
                tables.associate { "${it}_pkey" to """CREATE UNIQUE INDEX "${it}_pkey" ON public."$it" USING btree (id)""" },
        )
        val uniques = database.jdbc.sql(
            """select conrelid::regclass::text, pg_get_constraintdef(oid) from pg_constraint where contype = 'u' and conrelid::regclass::text like '"oidc%'""",
        ).query { rows, _ -> rows.getString(1) to rows.getString(2) }.list()
        assertThat(uniques).containsExactlyInAnyOrderElementsOf(hashes.map { (table, column) -> "\"$table\"" to """UNIQUE ("$column")""" })
        assertThat(after.filter { it[0] in tables && it[1] == "createdAt" }.map { it[4] }).containsExactly("CURRENT_TIMESTAMP", "CURRENT_TIMESTAMP", "CURRENT_TIMESTAMP")
        val text = Files.readString(Repo.root.resolve("db/migrations/0006_oidc.sql"))
        assertThat(text).startsWith("-- OpenID Connect").contains("Instant Rollback")
        assertThat(Regex("alter table").containsMatchIn(text)).isFalse()
    }

    @Test
    fun `0007_user_names is exactly the plan's`() {
        assertThat(Files.readString(Repo.root.resolve("db/migrations/0007_user_names.sql"))).isEqualTo(
            "-- An account's first and last name, which registration asks for and Settings changes; never unique, never an identifier." +
                " Nullable: older code ignores them, and the owner and earlier accounts have none until they set one.\n" +
                "alter table \"user\" add column \"firstName\" text, add column \"lastName\" text;\n",
        )
    }

    @Test
    fun `0007_user_names gives every account, the owner's too, no name until it sets one`() {
        val database = migratedTo(6)
        database.jdbc.sql("""insert into "user" ("id", "name", "email", "emailVerified", "role") values ('owner', 'Owner', 'owner@example.com', true, 'owner')""").update()
        assertThat(connect(database) { Migrator(it).migrate(files) }).containsExactly("0007_user_names.sql")
        assertThat(database.jdbc.sql("""select "firstName", "lastName" from "user"""").query { rows, _ -> rows.getString(1) to rows.getString(2) }.single())
            .isEqualTo(null to null)
    }

    @Test
    fun `a database with 0007_user_names but not 0006_oidc is told to migrate and then gets 0006_oidc`() {
        val database = migratedTo(5)
        val names = files.single { it.name == "0007_user_names.sql" }
        database.migrate(listOf(names))
        database.jdbc.sql("""insert into "schemaMigration" ("name") values (?)""").param(names.name).update()
        assertThat(connect(database) { MigrationCheck.problem(it, files) })
            .isEqualTo("The database is missing a migration; run npm run db:migrate.\n\nNot applied yet: 0006_oidc.sql.")
        assertThat(connect(database) { Migrator(it).migrate(files) }).containsExactly("0006_oidc.sql")
        assertThat(ledger(database)).isEqualTo(files.map { it.name })
    }

    @Test
    fun `the migrator makes the ledger, applies what is missing in order, then nothing`() {
        val database = TestDatabase.fresh(0).also { databases.add(it) }
        val heard = ArrayList<String>()
        val applied = connect(database) { Migrator(it).migrate(files) { name -> heard.add(name) } }
        assertThat(applied).isEqualTo(files.map { it.name })
        assertThat(heard).isEqualTo(applied)
        assertThat(ledger(database)).isEqualTo(applied)
        assertThat(connect(database) { Migrator(it).migrate(files) }).isEmpty()
        assertThat(connect(database) { MigrationCheck.problem(it, files) }).isNull()
    }

    @Test
    fun `a migration keeps the release before it running - a column it adds to an existing table is nullable or has a default`() {
        val database = TestDatabase.fresh(0).also { databases.add(it) }
        fun columns() = database.jdbc.sql(
            """select "table_name", "column_name", "is_nullable", "column_default" from information_schema.columns where "table_schema" = 'public'""",
        ).query { rows, _ -> listOf(rows.getString(1), rows.getString(2), rows.getString(3), rows.getString(4)) }.list()
        val required = ArrayList<String>()
        for (migration in files) {
            val before = columns()
            database.migrate(listOf(migration))
            for (column in columns()) {
                val onOldTable = before.any { it[0] == column[0] }
                val isNew = before.none { it[0] == column[0] && it[1] == column[1] }
                if (onOldTable && isNew && column[2] == "NO" && column[3] == null) required.add("${migration.name}: ${column[0]}.${column[1]}")
            }
        }
        assertThat(required).isEmpty()
    }

    @Test
    fun `at 0002 the check says to migrate, and 0003 then makes the single account the owner`() {
        val database = migratedTo(2)
        database.jdbc.sql("""insert into "user" ("id", "name", "email", "emailVerified", "twoFactorEnabled") values ('owner', 'Owner', 'owner@example.com', true, true)""").update()
        val problem = connect(database) { MigrationCheck.problem(it, files) }
        assertThat(problem).matches("(?s)The database is missing a migration; run npm run db:migrate\\.\n\nDatabase schema mismatch.*user\\.role.*")
        val applied = connect(database) { Migrator(it).migrate(files) }
        assertThat(applied).contains("0003_user_role.sql")
        assertThat(database.jdbc.sql("""select "id", "role" from "user"""").query { rows, _ -> rows.getString(1) to rows.getString(2) }.list())
            .containsExactly("owner" to "owner")
    }

    @Test
    fun `at 0002 with two accounts, 0003 fails on user_one_owner_idx and leaves the database at 0002`() {
        val database = migratedTo(2)
        for (id in listOf("one", "two")) {
            database.jdbc.sql("""insert into "user" ("id", "name", "email", "emailVerified") values (?, ?, ?, true)""").params(id, id, "$id@example.com").update()
        }
        assertThatThrownBy { connect(database) { Migrator(it).migrate(files) } }.isInstanceOf(SQLException::class.java).hasMessageContaining("user_one_owner_idx")
        assertThat(ledger(database)).isEqualTo(files.take(2).map { it.name })
        assertThat(database.jdbc.sql("""select count(*) from information_schema.columns where "table_name" = 'user' and "column_name" = 'role'""").query(Int::class.java).single()).isZero()
    }

    @Test
    fun `0004 lets an account be premium and keeps one owner and the member default`() {
        val database = migratedTo(3)
        fun insert(id: String, role: String?) = if (role == null) {
            database.jdbc.sql("""insert into "user" ("id", "name", "email", "emailVerified") values (?, ?, ?, false)""").params(id, id, "$id@example.com").update()
        } else {
            database.jdbc.sql("""insert into "user" ("id", "name", "email", "emailVerified", "role") values (?, ?, ?, false, ?)""").params(id, id, "$id@example.com", role).update()
        }
        insert("owner", "owner")
        assertThatThrownBy { insert("early", "premium") }.hasMessageContaining("user_role_check")
        val applied = connect(database) { Migrator(it).migrate(files) }
        assertThat(applied).startsWith("0004_premium_role.sql")
        insert("premium", "premium")
        insert("member", "member")
        insert("unset", null)
        assertThatThrownBy { insert("second", "owner") }.hasMessageContaining("user_one_owner_idx")
        assertThat(database.jdbc.sql("""select "id", "role" from "user" order by "id"""").query { rows, _ -> rows.getString(1) to rows.getString(2) }.list())
            .containsExactly("member" to "member", "owner" to "owner", "premium" to "premium", "unset" to "member")
    }

    @Test
    fun `at 0003 the check lists the files not applied yet`() {
        val database = migratedTo(3)
        assertThat(connect(database) { MigrationCheck.problem(it, files) })
            .isEqualTo("The database is missing a migration; run npm run db:migrate.\n\nNot applied yet: 0004_premium_role.sql, 0005_totp_last_step.sql, 0006_oidc.sql, 0007_user_names.sql.")
        val bare = TestDatabase.fresh().also { databases.add(it) }
        assertThat(connect(bare) { MigrationCheck.unapplied(it, files) }).isEmpty()
    }

    @Test
    fun `the migrator gives up on a table another transaction holds, and leaves the database as it was`() {
        val database = migratedTo(3)
        database.dataSource.connection.use { holder ->
            holder.autoCommit = false
            holder.createStatement().use { it.execute("""select count(*) from "user"""") }
            val started = System.nanoTime()
            assertThatThrownBy { connect(database) { Migrator(it).migrate(files) } }.hasMessageContaining("canceling statement due to lock timeout")
            assertThat((System.nanoTime() - started) / 1_000_000).isBetween(4_000L, 30_000L)
            holder.rollback()
        }
        assertThat(ledger(database)).isEqualTo(files.take(3).map { it.name })
        assertThat(connect(database) { Migrator(it).migrate(files) }).startsWith("0004_premium_role.sql")
    }

    @Test
    fun `a migrated database allows each role and refuses another`() {
        val database = migratedTo(files.size)
        for (role in Role.entries) {
            database.jdbc.sql("""insert into "user" ("id", "name", "email", "emailVerified", "role") values (?, ?, ?, false, ?)""").params(role.wire, role.wire, "${role.wire}@example.com", role.wire).update()
        }
        assertThatThrownBy {
            database.jdbc.sql("""insert into "user" ("id", "name", "email", "emailVerified", "role") values ('admin', 'admin', 'admin@example.com', false, 'admin')""").update()
        }.hasMessageContaining("user_role_check")
    }

    @Test
    fun `the docs' SQL makes an owner made before invites the owner again, with the email typed in capitals`() {
        val database = migratedTo(files.size)
        database.jdbc.sql("""insert into "user" ("id", "name", "email", "emailVerified") values ('owner', 'Owner', 'owner@example.com', true)""").update()
        database.jdbc.sql("""insert into "user" ("id", "name", "email", "emailVerified") values ('member', 'Member', 'member@example.com', false)""").update()
        val docs = Files.readString(Repo.root.resolve("docs/owner-sign-in.md"))
        val promote = Regex("update \"user\" set \"role\" = 'owner' where [^`]*").find(docs)?.value
        assertThat(promote).isNotNull()
        assertThat(database.jdbc.sql(promote!!.replace("you@example.com", "member@example.com")).update()).isZero()
        assertThat(database.jdbc.sql(promote.replace("you@example.com", "OWNER@EXAMPLE.COM")).update()).isEqualTo(1)
        assertThat(database.jdbc.sql("""select "role" from "user" where "id" = 'owner'""").query(String::class.java).single()).isEqualTo("owner")
        for (pattern in listOf("delete from \"session\" where [^`]*", "delete from \"user\" where [^`]*", "select \"role\" from \"user\" where [^`]*", "update \"user\" set \"email\" = [^`]*")) {
            val sql = Regex(pattern).find(docs)?.value
            assertThat(sql).`as`(pattern).isNotNull()
            val runnable = sql!!.replace("someone@example.com", "MEMBER@EXAMPLE.COM").replace("you@example.com", "OWNER@EXAMPLE.COM")
            database.dataSource.connection.use { connection -> connection.createStatement().use { it.execute(runnable) } }
        }
        assertThat(database.jdbc.sql("""select count(*) from "user" where "id" = 'member'""").query(Int::class.java).single()).isZero()
    }
}
