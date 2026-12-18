package com.gahyki.theweb.support

import org.springframework.jdbc.core.simple.JdbcClient

/**
 * Looks for secrets where they must not be. Rows may hold a secret's stored form (a hash, a
 * ciphertext), never the plain value. Log lines may hold neither, nor a session token or an email.
 */
object SecretScan {
    /** Every text value in every public table. */
    fun rowValues(jdbc: JdbcClient): List<String> {
        val columns = jdbc.sql(
            """select "table_name", "column_name" from information_schema.columns
               where "table_schema" = current_schema() and "data_type" = 'text'""",
        ).query { rows, _ -> rows.getString(1) to rows.getString(2) }.list()
        return columns.flatMap { (table, column) ->
            jdbc.sql("select \"$column\" from \"$table\" where \"$column\" is not null").query(String::class.java).list().filterNotNull()
        }
    }

    /** The plain secrets found in the rows. */
    fun inRows(jdbc: JdbcClient, secrets: List<String>): List<String> {
        val values = rowValues(jdbc)
        return secrets.filter { secret -> secret.isNotEmpty() && values.any { secret in it } }
    }

    /** Plain secrets and stored forms found in the log lines. */
    fun inLogs(lines: List<String>, secrets: List<String>, storedForms: List<String> = emptyList()): List<String> =
        (secrets + storedForms).filter { needle -> needle.isNotEmpty() && lines.any { needle in it } }

    /** The stored forms in the rows that a log line must never carry: hashes, ciphertexts, tokens. */
    fun storedForms(jdbc: JdbcClient): List<String> {
        val forms = ArrayList<String>()
        fun add(sql: String) = forms.addAll(jdbc.sql(sql).query(String::class.java).list().filterNotNull())
        add("""select "password" from "account" where "password" is not null""")
        add("""select "secret" from "twoFactor"""")
        add("""select "backupCodes" from "twoFactor"""")
        add("""select "token" from "session"""")
        add("""select "email" from "user"""")
        return forms
    }
}
