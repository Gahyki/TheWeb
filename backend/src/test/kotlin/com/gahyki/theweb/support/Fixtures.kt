package com.gahyki.theweb.support

import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.crypto.BackupCodes
import com.gahyki.theweb.crypto.Base32Text
import com.gahyki.theweb.crypto.CookieSigner
import com.gahyki.theweb.crypto.PasswordHash
import com.gahyki.theweb.crypto.RandomText
import com.gahyki.theweb.crypto.SecretBox
import com.gahyki.theweb.crypto.Totp
import com.gahyki.theweb.db.toTimestamp
import com.gahyki.theweb.json.JsonWriter
import org.springframework.jdbc.core.simple.JdbcClient
import java.net.URI
import java.time.Duration
import java.time.Instant

/** A TOTP code for an explicit step, so a test never depends on the wall clock. */
object TotpHelper {
    fun code(secret: String, step: Long): String = Totp.code(Totp.key(secret), step)

    fun code(secret: String, at: Instant): String = code(secret, Totp.step(at.toEpochMilli()))

    /** The base32 setup key in an otpauth:// URI. */
    fun secretOf(totpURI: String): String = URI(totpURI).rawQuery.split('&').first { it.startsWith("secret=") }.removePrefix("secret=")

    /** The code for an otpauth:// URI's key at a step. */
    fun codeAt(totpURI: String, step: Long): String = Totp.code(Base32Text.decode(secretOf(totpURI)), step)
}

/** Accounts and sessions written straight into the database, in Better Auth's format. */
class Fixtures(private val jdbc: JdbcClient, secret: String = TestEnv.SECRET) {
    val box = SecretBox(secret)
    val signer = CookieSigner(secret)
    val random = RandomText()
    val hasher = PasswordHash()

    data class Person(
        val id: String,
        val email: String,
        val role: String?,
        val password: String,
        val totpSecret: String,
        val backupCodes: List<String>,
    )

    /**
     * A user with a credential account and a verified twoFactor row. `role` is written as given,
     * so a test can store "admin" or null; `twoFactorEnabled` likewise.
     */
    fun person(
        email: String,
        role: String? = Role.MEMBER.wire,
        password: String = "correct horse battery staple",
        twoFactorEnabled: Boolean? = true,
        now: Instant = TestClock.START,
        name: String = "Someone",
    ): Person {
        val id = random.id()
        val at = now.toTimestamp()
        jdbc.sql(
            """insert into "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt", "twoFactorEnabled", "role")
               values (?, ?, ?, false, ?, ?, ?, coalesce(?, 'member'))""",
        ).params(listOf(id, name, email, at, at, twoFactorEnabled, role)).update()
        jdbc.sql(
            """insert into "account" ("id", "accountId", "providerId", "userId", "password", "createdAt", "updatedAt")
               values (?, ?, 'credential', ?, ?, ?, ?)""",
        ).params(random.id(), id, id, hasher.hash(password), at, at).update()
        val secret = random.text(32)
        val codes = BackupCodes.generate(random)
        jdbc.sql(
            """insert into "twoFactor" ("id", "secret", "backupCodes", "userId", "verified") values (?, ?, ?, ?, true)""",
        ).params(random.id(), box.encrypt(secret), box.encrypt(JsonWriter.write(codes)), id).update()
        return Person(id, email, role, password, secret, codes)
    }

    fun owner(email: String = TestEnv.OWNER_EMAIL, now: Instant = TestClock.START): Person = person(email, Role.OWNER.wire, now = now, name = "Owner")

    /** A session row for `userId`; returns its raw token. */
    fun session(userId: String, twoFactorVerified: Boolean = true, createdAt: Instant = TestClock.START, lifetime: Duration = Duration.ofDays(1)): String {
        val token = random.id()
        jdbc.sql(
            """insert into "session" ("id", "expiresAt", "token", "createdAt", "updatedAt", "ipAddress", "userAgent", "userId", "twoFactorVerified")
               values (?, ?, ?, ?, ?, '', '', ?, ?)""",
        ).params(random.id(), createdAt.plus(lifetime).toTimestamp(), token, createdAt.toTimestamp(), createdAt.toTimestamp(), userId, twoFactorVerified).update()
        return token
    }

    /** `name=<signed value>` as a Cookie header part. */
    fun cookie(name: String, value: String, signer: CookieSigner = this.signer): String = "$name=${signer.sign(value)}"

    fun sessionCookie(token: String, prefix: String = ""): String = cookie("${prefix}better-auth.session_token", token)
}
