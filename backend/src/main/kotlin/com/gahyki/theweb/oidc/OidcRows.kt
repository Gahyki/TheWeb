package com.gahyki.theweb.oidc

import com.gahyki.theweb.config.Logs
import com.gahyki.theweb.crypto.SigningKey
import com.gahyki.theweb.db.Db
import com.gahyki.theweb.db.Ids
import com.gahyki.theweb.db.toTimestamp
import org.springframework.transaction.support.TransactionSynchronizationManager
import java.security.MessageDigest
import java.security.SecureRandom
import java.sql.ResultSet
import java.sql.Timestamp
import java.time.Clock
import java.time.Instant
import java.util.concurrent.atomic.AtomicLong

/** What a code is issued for; the token exchange holds the request to it. */
data class CodeGrant(
    val clientId: String,
    val redirectUri: String,
    val scope: String,
    val nonce: String,
    val codeChallenge: String,
    val userId: String,
    val sessionId: String,
) {
    override fun toString(): String = "CodeGrant(clientId=$clientId, scope=$scope)"
}

/** A code just marked used, with the family its tokens join. */
data class CodeRow(val familyId: String, val grant: CodeGrant)

/** The refresh token presented, as stored. */
data class RefreshRow(
    val id: String,
    val familyId: String,
    val generation: Int,
    val clientId: String,
    val scope: String,
    val userId: String,
    val sessionId: String,
    val expiresAt: Instant,
)

/** A live access token, as userinfo reads it. */
data class AccessRow(val familyId: String, val clientId: String, val scope: String, val userId: String, val sessionId: String, val expiresAt: Instant)

/** A new access token and refresh token in the clear: they go out once, in the token answer. */
class IssuedTokens(val accessToken: String, val refreshToken: String) {
    override fun toString(): String = "IssuedTokens"
}

/** The caller's yes, inside the same transaction: what it found, and the session's end, which the refresh token keeps. */
data class Admission<out T>(val value: T, val sessionExpiresAt: Instant)

sealed interface Redeemed<out T> {
    data class Issued<T>(val code: CodeRow, val value: T, val tokens: IssuedTokens) : Redeemed<T>

    /** The caller said no; the code is used up all the same. */
    data object NotAdmitted : Redeemed<Nothing>

    /** This client's code, used before: its family is revoked. */
    data object Replayed : Redeemed<Nothing>

    /** No live, unused code of this client's: another client's, expired or made up. Nothing changed. */
    data object Unknown : Redeemed<Nothing>
}

sealed interface Refreshed<out T> {
    data class Rotated<T>(val token: RefreshRow, val value: T, val tokens: IssuedTokens) : Refreshed<T>

    /** The caller said no; nothing changed. */
    data object NotAdmitted : Refreshed<Nothing>

    /** A newer token of the family has been used: the family is revoked. */
    data object Reused : Refreshed<Nothing>

    /** Not this client's, revoked, expired or made up. Nothing changed. */
    data object Refused : Refreshed<Nothing>
}

enum class Revoked { FAMILY, UNKNOWN, OTHER_CLIENT }

/**
 * Codes, refresh tokens and access tokens. Each is 32 random bytes in base64url, stored only as
 * base64url(SHA-256(<kind prefix> + token)), and every statement that changes one names the
 * client it was issued to. A family is what one code grew: its refresh tokens in generations, and
 * their access tokens. Revoking a family marks its refresh tokens revoked and deletes its access
 * tokens. Changes to a family lock its refresh rows first, then read them afresh, so two
 * requests for one family go one after the other. A grant or a revoke locks its user and session
 * rows before anything else, in the order a delete takes them, so a sign-out or a removal at the
 * same moment waits for it rather than deadlocking with it, whatever order the delete's cascades
 * run in.
 */
class OidcRows(private val db: Db, private val ids: Ids, private val random: SecureRandom, private val clock: Clock) {
    private val nextPrune = AtomicLong(Long.MIN_VALUE)

    /** A code for `grant`, good for 60 s, starting a new family. */
    fun createCode(grant: CodeGrant, now: Instant): String {
        prune(now)
        val code = newToken()
        db.jdbc.sql(
            """insert into "oidcCode" ("id", "codeHash", "clientId", "redirectUri", "scope", "nonce", "codeChallenge", "familyId", "userId", "sessionId", "expiresAt", "createdAt")
               values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        ).params(
            ids.next(), hash(CODE, code), grant.clientId, grant.redirectUri, grant.scope, grant.nonce, grant.codeChallenge, ids.next(),
            grant.userId, grant.sessionId, now.plusSeconds(CODE_SECONDS).toTimestamp(), now.toTimestamp(),
        ).update()
        return code
    }

    /**
     * Uses `code` once, if it is `clientId`'s, unused and live, then asks `admit`. A second use of
     * this client's code revokes what the first one issued.
     */
    fun <T> redeemCode(code: String, clientId: String, now: Instant, admit: (CodeRow) -> Admission<T>?): Redeemed<T> {
        prune(now)
        val codeHash = hash(CODE, code)
        return db.inTransaction {
            db.jdbc.sql("""select 1 from "oidcCode" t $ACCOUNT_LOCK where t."codeHash" = ? and t."clientId" = ? for key share of u, s""")
                .params(codeHash, clientId).query(Int::class.java).list()
            val row = db.jdbc.sql(
                """update "oidcCode" set "usedAt" = ? where "codeHash" = ? and "clientId" = ? and "usedAt" is null and "expiresAt" > ?
                   returning "familyId", "clientId", "redirectUri", "scope", "nonce", "codeChallenge", "userId", "sessionId"""",
            ).params(now.toTimestamp(), codeHash, clientId, now.toTimestamp()).query { rows, _ ->
                CodeRow(rows.getString(1), CodeGrant(rows.getString(2), rows.getString(3), rows.getString(4), rows.getString(5), rows.getString(6), rows.getString(7), rows.getString(8)))
            }.optional().orElse(null)
            if (row == null) {
                val usedFamily = db.jdbc.sql("""select "familyId" from "oidcCode" where "codeHash" = ? and "clientId" = ? and "usedAt" is not null""")
                    .params(codeHash, clientId).query(String::class.java).optional().orElse(null)
                    ?: return@inTransaction Redeemed.Unknown
                revokeFamily(usedFamily, clientId, now)
                return@inTransaction Redeemed.Replayed
            }
            val admitted = admit(row) ?: return@inTransaction Redeemed.NotAdmitted
            val grant = row.grant
            Redeemed.Issued(row, admitted.value, issue(row.familyId, 0, null, clientId, grant.scope, grant.userId, grant.sessionId, admitted.sessionExpiresAt, now))
        }
    }

    /**
     * Rotates `token` if it is `clientId`'s, unrevoked and live, by the newest-used-token rule: when
     * a token of a later generation has been used, this one is a copy and the family is revoked;
     * otherwise (this is the newest, or every newer one went unused, as when an answer was lost)
     * it is marked used and a new generation is issued, once `admit` says yes.
     */
    fun <T> refresh(token: String, clientId: String, now: Instant, admit: (RefreshRow) -> Admission<T>?): Refreshed<T> {
        prune(now)
        val tokenHash = hash(REFRESH, token)
        return db.inTransaction {
            val familyId = db.jdbc.sql("""select t."familyId" from "oidcRefreshToken" t $ACCOUNT_LOCK where t."tokenHash" = ? and t."clientId" = ? for key share of u, s""")
                .params(tokenHash, clientId).query(String::class.java).optional().orElse(null)
                ?: return@inTransaction Refreshed.Refused
            lockFamily(familyId, clientId)
            val family = db.jdbc.sql(
                """select "id", "familyId", "generation", "clientId", "scope", "userId", "sessionId", "expiresAt", "tokenHash", "usedAt", "revokedAt"
                   from "oidcRefreshToken" where "familyId" = ? and "clientId" = ? order by "generation"""",
            ).params(familyId, clientId).query { rows, _ -> FamilyRow(refreshRow(rows), rows.getString(9), rows.getObject(10) != null, rows.getObject(11) != null) }.list()
            val presented = family.firstOrNull { it.tokenHash == tokenHash } ?: return@inTransaction Refreshed.Refused
            if (presented.revoked || presented.row.expiresAt.isBefore(now)) return@inTransaction Refreshed.Refused
            if (family.any { it.used && it.row.generation > presented.row.generation }) {
                revokeFamily(familyId, clientId, now)
                return@inTransaction Refreshed.Reused
            }
            val admitted = admit(presented.row) ?: return@inTransaction Refreshed.NotAdmitted
            if (!presented.used) {
                db.jdbc.sql("""update "oidcRefreshToken" set "usedAt" = ? where "id" = ?""").params(now.toTimestamp(), presented.row.id).update()
            }
            val next = family.maxOf { it.row.generation } + 1
            val row = presented.row
            Refreshed.Rotated(row, admitted.value, issue(familyId, next, row.id, clientId, row.scope, row.userId, row.sessionId, admitted.sessionExpiresAt, now))
        }
    }

    /** The access token's row while it lives; any client's, since a Bearer call names none. */
    fun accessToken(token: String, now: Instant): AccessRow? = db.jdbc.sql(
        """select "familyId", "clientId", "scope", "userId", "sessionId", "expiresAt" from "oidcAccessToken" where "tokenHash" = ? and "expiresAt" > ?""",
    ).params(hash(ACCESS, token), now.toTimestamp()).query { rows, _ ->
        AccessRow(rows.getString(1), rows.getString(2), rows.getString(3), rows.getString(4), rows.getString(5), rows.getObject(6, Timestamp::class.java).toInstant())
    }.optional().orElse(null)

    /** RFC 7009: a refresh or access token of `clientId`'s revokes its whole family; another client's changes nothing. */
    fun revoke(token: String, clientId: String, now: Instant): Revoked {
        prune(now)
        return db.inTransaction {
            val owner = db.jdbc.sql(
                """select t."familyId", t."clientId" from (
                     select "familyId", "clientId", "userId", "sessionId" from "oidcRefreshToken" where "tokenHash" = ?
                     union all select "familyId", "clientId", "userId", "sessionId" from "oidcAccessToken" where "tokenHash" = ? limit 1
                   ) t $ACCOUNT_LOCK for key share of u, s""",
            ).params(hash(REFRESH, token), hash(ACCESS, token)).query { rows, _ -> rows.getString(1) to rows.getString(2) }.optional().orElse(null)
                ?: return@inTransaction Revoked.UNKNOWN
            if (owner.second != clientId) return@inTransaction Revoked.OTHER_CLIENT
            revokeFamily(owner.first, clientId, now)
            Revoked.FAMILY
        }
    }

    /**
     * Rows past their end, at most once a minute per instance and never inside a caller's
     * transaction. Codes stay an hour longer, so a late second use still revokes. A failure is
     * logged and fails nothing else.
     */
    fun prune(now: Instant) {
        if (TransactionSynchronizationManager.isActualTransactionActive()) return
        val ms = clock.millis()
        val next = nextPrune.get()
        if (ms < next || !nextPrune.compareAndSet(next, ms + PRUNE_INTERVAL_MS)) return
        try {
            db.jdbc.sql("""delete from "oidcCode" where "expiresAt" < ?""").param(now.minusSeconds(CODE_KEPT_SECONDS).toTimestamp()).update()
            db.jdbc.sql("""delete from "oidcRefreshToken" where "expiresAt" < ?""").param(now.toTimestamp()).update()
            db.jdbc.sql("""delete from "oidcAccessToken" where "expiresAt" < ?""").param(now.toTimestamp()).update()
        } catch (error: Exception) {
            Logs.failure("OpenID Connect prune failed.", error)
        }
    }

    private class FamilyRow(val row: RefreshRow, val tokenHash: String, val used: Boolean, val revoked: Boolean)

    private fun refreshRow(rows: ResultSet) = RefreshRow(
        id = rows.getString(1),
        familyId = rows.getString(2),
        generation = rows.getInt(3),
        clientId = rows.getString(4),
        scope = rows.getString(5),
        userId = rows.getString(6),
        sessionId = rows.getString(7),
        expiresAt = rows.getObject(8, Timestamp::class.java).toInstant(),
    )

    /** Read the family after this: a row another transaction added while this one waited shows only to later statements. */
    private fun lockFamily(familyId: String, clientId: String) {
        db.jdbc.sql("""select "id" from "oidcRefreshToken" where "familyId" = ? and "clientId" = ? for update""").params(familyId, clientId).query(String::class.java).list()
    }

    private fun revokeFamily(familyId: String, clientId: String, now: Instant) {
        lockFamily(familyId, clientId)
        db.jdbc.sql("""update "oidcRefreshToken" set "revokedAt" = ? where "familyId" = ? and "clientId" = ? and "revokedAt" is null""")
            .params(now.toTimestamp(), familyId, clientId).update()
        db.jdbc.sql("""delete from "oidcAccessToken" where "familyId" = ? and "clientId" = ?""").params(familyId, clientId).update()
    }

    private fun issue(
        familyId: String,
        generation: Int,
        parentId: String?,
        clientId: String,
        scope: String,
        userId: String,
        sessionId: String,
        refreshExpiresAt: Instant,
        now: Instant,
    ): IssuedTokens {
        val refresh = newToken()
        val access = newToken()
        val at = now.toTimestamp()
        db.jdbc.sql(
            """insert into "oidcRefreshToken" ("id", "tokenHash", "familyId", "generation", "parentId", "clientId", "scope", "userId", "sessionId", "expiresAt", "createdAt")
               values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        ).params(listOf(ids.next(), hash(REFRESH, refresh), familyId, generation, parentId, clientId, scope, userId, sessionId, refreshExpiresAt.toTimestamp(), at)).update()
        db.jdbc.sql(
            """insert into "oidcAccessToken" ("id", "tokenHash", "familyId", "clientId", "scope", "userId", "sessionId", "expiresAt", "createdAt")
               values (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        ).params(ids.next(), hash(ACCESS, access), familyId, clientId, scope, userId, sessionId, now.plusSeconds(ACCESS_SECONDS).toTimestamp(), at).update()
        return IssuedTokens(access, refresh)
    }

    private fun newToken(): String = SigningKey.base64Url(ByteArray(TOKEN_BYTES).also(random::nextBytes))

    companion object {
        const val CODE_SECONDS = 60L
        const val ACCESS_SECONDS = 600L
        const val CODE_KEPT_SECONDS = 3600L
        const val PRUNE_INTERVAL_MS = 60_000L
        private const val TOKEN_BYTES = 32

        /** The user and session rows of `t`, which `for key share of u, s` locks in the order a delete of the user takes them. */
        private const val ACCOUNT_LOCK = """join "user" u on u."id" = t."userId" join "session" s on s."id" = t."sessionId""""

        /** What newToken makes, so a route can refuse anything else before the database. */
        val TOKEN = Regex("[A-Za-z0-9_-]{43}")

        const val CODE = "oidc-code:"
        const val REFRESH = "oidc-refresh:"
        const val ACCESS = "oidc-access:"

        /** The stored form: base64url, no padding, of SHA-256 over the kind's prefix and the token. */
        fun hash(prefix: String, token: String): String =
            SigningKey.base64Url(MessageDigest.getInstance("SHA-256").digest((prefix + token).toByteArray(Charsets.UTF_8)))
    }
}
