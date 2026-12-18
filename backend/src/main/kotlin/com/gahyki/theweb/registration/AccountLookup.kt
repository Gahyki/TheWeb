package com.gahyki.theweb.registration

import com.gahyki.theweb.db.Db
import java.text.Normalizer
import java.util.Locale

/** Better Auth's findUserByEmail: `email = lower(x)`, then the same text under NFC and lowercase. */
class AccountLookup(private val db: Db) {
    /** The account's stored role as written, which may be no role at all. */
    class Existing(val email: String, val role: String?)

    fun findByEmail(email: String): Existing? {
        val found = db.jdbc.sql("""select "email", "role" from "user" where "email" = ?""").param(email.lowercase(Locale.ROOT))
            .query { rows, _ -> Existing(rows.getString(1), rows.getString(2)) }.optional().orElse(null) ?: return null
        return found.takeIf { folded(it.email) == folded(email) }
    }

    private fun folded(text: String) = Normalizer.normalize(text, Normalizer.Form.NFC).lowercase(Locale.ROOT)
}
