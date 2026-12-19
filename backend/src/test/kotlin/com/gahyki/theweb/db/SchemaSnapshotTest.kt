package com.gahyki.theweb.db

import com.gahyki.theweb.json.JsonBool
import com.gahyki.theweb.json.JsonObject
import com.gahyki.theweb.json.JsonString
import com.gahyki.theweb.json.StrictJson
import com.gahyki.theweb.support.TestDatabase
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestInstance

/** The migrated schema against a snapshot of Better Auth 1.7.30's getSchema, which the TypeScript backend still needs. */
@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class SchemaSnapshotTest {
    private val snapshot = javaClass.getResourceAsStream("/better-auth-1.7.30-schema.json")!!.use {
        StrictJson.parse(it.readBytes().toString(Charsets.UTF_8))
    } as JsonObject
    private val tables = snapshot["tables"] as JsonObject
    private val database = TestDatabase.fresh()

    private data class Column(val type: String, val nullable: Boolean, val default: String?)

    private val columns: Map<String, Map<String, Column>> = database.jdbc.sql(
        """select "table_name", "column_name", "data_type", "is_nullable", "column_default" from information_schema.columns where "table_schema" = 'public'""",
    ).query { rows, _ -> Triple(rows.getString(1), rows.getString(2), Column(rows.getString(3), rows.getString(4) == "YES", rows.getString(5))) }
        .list().groupBy({ it.first }, { it.second to it.third }).mapValues { (_, list) -> list.toMap() }

    @AfterAll
    fun drop() = database.close()

    @Test
    fun `every table and column Better Auth needs exists with its type and nullability`() {
        for ((table, fields) in tables.fields) {
            val actual = columns[table] ?: error("missing table $table")
            assertThat(actual).`as`("$table.id").containsKey("id")
            for ((name, value) in (fields as JsonObject).fields) {
                val field = value as JsonObject
                val column = actual[name] ?: error("missing column $table.$name")
                val type = (field["type"] as JsonString).value
                val bigint = (field["bigint"] as JsonBool).value
                val expected = when (type) {
                    "string" -> "text"
                    "boolean" -> "boolean"
                    "date" -> "timestamp with time zone"
                    "number" -> if (bigint) "bigint" else "integer"
                    else -> error(type)
                }
                assertThat(column.type).`as`("$table.$name").isEqualTo(expected)
                if ((field["required"] as JsonBool).value) assertThat(column.nullable).`as`("$table.$name required").isFalse()
                else assertThat(column.nullable || column.default != null).`as`("$table.$name optional").isTrue()
            }
        }
    }

    @Test
    fun `a column outside the snapshot is nullable or has a default`() {
        val outside = ArrayList<String>()
        for ((table, fields) in tables.fields) {
            val known = (fields as JsonObject).fields.keys + "id"
            for ((name, column) in columns[table]!!) {
                if (name !in known) {
                    outside.add("$table.$name")
                    assertThat(column.nullable || column.default != null).`as`("$table.$name").isTrue()
                }
            }
        }
        // information_schema has no order here, so neither does the list.
        assertThat(outside).containsExactlyInAnyOrder("twoFactor.lastAcceptedStep", "user.firstName", "user.lastName")
    }

    @Test
    fun `the session marker and the lockout counter can never be null`() {
        assertThat(columns["session"]!!["twoFactorVerified"]).isEqualTo(Column("boolean", false, "false"))
        assertThat(columns["twoFactor"]!!["failedVerificationCount"]).isEqualTo(Column("integer", false, "0"))
    }

    @Test
    fun `the scripts' column check is exactly the snapshot`() {
        val expected = tables.fields.mapValues { (_, fields) -> (listOf("id") + (fields as JsonObject).fields.keys).sorted() }
        assertThat(MigrationCheck.EXPECTED_COLUMNS.mapValues { it.value.sorted() }).isEqualTo(expected)
    }
}
