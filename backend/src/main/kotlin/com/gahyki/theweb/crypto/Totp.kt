package com.gahyki.theweb.crypto

import com.eatthepath.otp.HmacOneTimePasswordGenerator
import com.gahyki.theweb.text.JsUri
import com.gahyki.theweb.validation.ConstantTime
import org.bouncycastle.util.encoders.Base32
import java.util.Locale
import javax.crypto.spec.SecretKeySpec

/**
 * Better Auth's TOTP: HMAC-SHA1 keyed with the secret's UTF-8 bytes (not a base32 decode), six
 * digits, 30 s steps, and a window of one step either side. java-otp's string methods depend on
 * the default locale, so only its int method is used.
 */
object Totp {
    const val PERIOD_MS = 30_000L
    const val DIGITS = 6
    const val ISSUER = "Gahyki"
    private const val BASE32_PREFIX = "base32:"

    private val generator = HmacOneTimePasswordGenerator(DIGITS)

    /** The HMAC key for a stored (decrypted) secret. */
    fun key(secret: String): ByteArray =
        if (secret.startsWith(BASE32_PREFIX)) Base32Text.decode(secret.substring(BASE32_PREFIX.length).uppercase(Locale.ROOT))
        else secret.toByteArray(Charsets.UTF_8)

    fun step(nowMs: Long): Long = Math.floorDiv(nowMs, PERIOD_MS)

    /** The code for one step, as six ASCII digits. */
    fun code(key: ByteArray, step: Long): String {
        val value = generator.generateOneTimePassword(SecretKeySpec(key, "HmacSHA1"), step)
        return String.format(Locale.ROOT, "%06d", value)
    }

    /**
     * The step `code` belongs to among T-1, T and T+1, the latest if several, or null. All three
     * are computed and compared in constant time.
     */
    fun verify(key: ByteArray, code: String, nowMs: Long, compare: (String, String) -> Boolean = ConstantTime::equals): Long? {
        val now = step(nowMs)
        var matched: Long? = null
        for (step in now - 1..now + 1) {
            if (compare(code(key, step), code)) matched = step
        }
        return matched
    }

    /** The otpauth URI Better Auth writes for an account's email. */
    fun uri(secret: String, email: String): String =
        "otpauth://totp/${JsUri.encodeComponent(ISSUER)}:${JsUri.encodeComponent(email)}" +
            "?secret=${Base32Text.encode(secret.toByteArray(Charsets.UTF_8))}&issuer=$ISSUER&digits=$DIGITS&period=30"
}

/** RFC 4648 base32 without padding. */
object Base32Text {
    fun encode(bytes: ByteArray): String = Base32.toBase32String(bytes).trimEnd('=')

    fun decode(text: String): ByteArray {
        val padded = text.trimEnd('=').let { it + "=".repeat((8 - it.length % 8) % 8) }
        return Base32.decode(padded)
    }
}

/** Backup codes as Better Auth makes and stores them: ten `xxxxx-xxxxx`, stored as encrypted JSON. */
object BackupCodes {
    const val COUNT = 10

    fun generate(random: RandomText): List<String> =
        List(COUNT) { random.string(10, RandomText.BACKUP).let { "${it.substring(0, 5)}-${it.substring(5)}" } }
}
