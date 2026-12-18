package com.gahyki.theweb.site

import com.gahyki.theweb.validation.IpText
import com.gahyki.theweb.config.Logs
import com.gahyki.theweb.config.Settings
import com.gahyki.theweb.crypto.Hex
import com.gahyki.theweb.http.BodyKind
import com.gahyki.theweb.http.ErrorFamily
import com.gahyki.theweb.http.Guard
import com.gahyki.theweb.http.Reply
import com.gahyki.theweb.http.RouteSpec
import com.gahyki.theweb.json.JsonValue
import com.gahyki.theweb.json.JsonWriter
import com.gahyki.theweb.json.obj
import com.gahyki.theweb.mail.Mail
import com.gahyki.theweb.mail.Mailer
import com.gahyki.theweb.mail.SendResult
import com.gahyki.theweb.validation.ContactText
import com.gahyki.theweb.validation.Email
import com.gahyki.theweb.validation.ObjectSchema
import com.gahyki.theweb.validation.jsTrim
import java.security.MessageDigest
import java.time.Clock
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap

/**
 * The contact limit as express-rate-limit 8.7.5 keeps it in memory: a fixed window from each
 * client's first hit, every request that reaches it counted (refused ones too), and draft-8 headers.
 */
class ContactLimiter(private val limit: Int, private val windowMs: Long, private val clock: Clock) {
    data class Hit(val key: String, val hits: Int, val resetAt: Long, val now: Long, val limit: Int, val windowMs: Long) {
        val blocked: Boolean get() = hits > limit
        val remaining: Int get() = maxOf(limit - hits, 0)
        val resetSeconds: Long get() = maxOf(0, Math.ceilDiv(resetAt - now, 1000L))

        fun headers(): List<Pair<String, String>> {
            val name = "\"${policyName(limit, windowMs)}\""
            val window = Math.ceilDiv(windowMs, 1000L)
            return listOf(
                "RateLimit" to "$name; r=$remaining; t=$resetSeconds",
                "RateLimit-Policy" to "$name; q=$limit; w=$window; pk=:${partitionKey(key)}:",
            )
        }
    }

    private class Client(val hits: Int, val resetAt: Long)

    private val clients = ConcurrentHashMap<String, Client>()

    @Volatile
    private var nextSweep = Long.MIN_VALUE

    /** Counts within the map's own per-key lock, so the sweep never drops a client that is being counted. */
    fun hit(ip: String?): Hit {
        val now = clock.millis()
        sweep(now)
        val key = keyOf(ip)
        val client = clients.compute(key) { _, old ->
            if (old == null || old.resetAt <= now) Client(1, now + windowMs) else Client(old.hits + 1, old.resetAt)
        }!!
        return Hit(key, client.hits, client.resetAt, now, limit, windowMs)
    }

    internal val clientCount: Int get() = clients.size

    /** Drops clients whose window is over, at most once a window. */
    private fun sweep(now: Long) {
        if (now < nextSweep) return
        nextSweep = now + windowMs
        for (key in clients.keys) clients.computeIfPresent(key) { _, client -> client.takeIf { it.resetAt > now } }
    }

    companion object {
        /** No client IP: one bucket for every such request. */
        const val NO_IP = "no-ip"

        /** The client IP; IPv6 by its /56 network, written as ip-address's networkForm. */
        fun keyOf(ip: String?): String {
            if (ip == null) return NO_IP
            val groups = IpText.v6Groups(ip) ?: return ip
            val masked = groups.copyOf()
            masked[3] = masked[3] and 0xff00
            for (i in 4 until 8) masked[i] = 0
            return compressed(masked) + "/56"
        }

        /** RFC 5952's short form: lowercase, no leading zeros, the first longest run of two or more zero groups as `::`. */
        fun compressed(groups: IntArray): String {
            var bestStart = -1
            var bestLength = 1
            var i = 0
            while (i < groups.size) {
                if (groups[i] != 0) {
                    i++
                    continue
                }
                val start = i
                while (i < groups.size && groups[i] == 0) i++
                if (i - start > bestLength) {
                    bestStart = start
                    bestLength = i - start
                }
            }
            val text = groups.map { it.toString(16) }
            if (bestStart < 0) return text.joinToString(":")
            val head = text.subList(0, bestStart).joinToString(":")
            val tail = text.subList(bestStart + bestLength, groups.size).joinToString(":")
            return "$head::$tail"
        }

        /** Base64 of the first 12 hex characters of sha256(key). */
        fun partitionKey(key: String): String {
            val hex = Hex.encode(MessageDigest.getInstance("SHA-256").digest(key.toByteArray(Charsets.UTF_8))).take(12)
            return Base64.getEncoder().encodeToString(hex.toByteArray(Charsets.US_ASCII))
        }

        /** `<limit>-in-<duration>`, the duration as JavaScript writes the number: 15min, 1.5min, 1hr, 2hrs, 1day. */
        fun policyName(limit: Int, windowMs: Long): String {
            val seconds = windowMs / 1000.0
            val minutes = seconds / 60
            val hours = minutes / 60
            val days = hours / 24
            val duration = when {
                seconds < 60 -> "${js(seconds)}sec"
                minutes < 60 -> "${js(minutes)}min"
                hours < 24 -> "${js(hours)}hr${if (hours > 1) "s" else ""}"
                else -> "${js(days)}day${if (days > 1) "s" else ""}"
            }
            return "$limit-in-$duration"
        }

        private fun js(number: Double): String = JsonWriter.number(number)
    }
}

/** A contact message after validation: what is mailed. */
data class ContactMessage(val name: String, val email: String, val message: String)

/**
 * The contact form's fields: exactly name, email and message, all strings. A field whose characters
 * break its rule is named in the answer, checking name, then email, then message; any other problem
 * gets the generic answer.
 */
object ContactForm {
    private const val FORMAT = "format"
    private const val LENGTH = "length"
    private val ORDER = listOf("name", "email", "message")

    val SCHEMA: ObjectSchema = ObjectSchema.of {
        string("name", check = { issue(ContactText.name(it)) })
        string("email", check = { email(it).second })
        string("message", check = { issue(ContactText.message(it)) })
    }

    private val FIELD_ERRORS = mapOf(
        "name" to "Names can only use letters (accents are fine), numbers, and basic punctuation.",
        "email" to "Please enter a valid email address.",
        "message" to "Messages can only use English letters, numbers, and basic punctuation.",
    )

    private fun issue(result: ContactText.Result): String? = when (result) {
        is ContactText.Result.Ok -> null
        ContactText.Result.Format -> FORMAT
        ContactText.Result.Length -> LENGTH
    }

    /** Trimmed, then the new email rule; the 254 cap is reported as a length problem, as zod did. */
    private fun email(raw: String): Pair<String, String?> {
        val email = raw.jsTrim()
        return when {
            !Email.hasNewEmailForm(email) -> email to FORMAT
            email.length > Email.MAX_LENGTH -> email to LENGTH
            else -> email to null
        }
    }

    sealed interface Result {
        data class Valid(val message: ContactMessage) : Result

        data class Invalid(val body: Map<String, Any?>) : Result
    }

    fun parse(body: JsonValue?): Result = when (val checked = SCHEMA.validate(body)) {
        is ObjectSchema.Result.Invalid -> {
            val field = ORDER.firstOrNull { name -> checked.issues.any { it.field == name && it.reason == FORMAT } }
            Result.Invalid(if (field == null) obj("error" to "Please check the contact form fields.") else obj("error" to FIELD_ERRORS[field], "field" to field))
        }
        is ObjectSchema.Result.Valid -> {
            val fields = checked.fields
            Result.Valid(
                ContactMessage(
                    name = (ContactText.name(fields.string("name")) as ContactText.Result.Ok).value,
                    email = email(fields.string("email")).first,
                    message = (ContactText.message(fields.string("message")) as ContactText.Result.Ok).value,
                ),
            )
        }
    }

    const val SUBJECT = "New message from your personal website"

    fun mail(settings: Settings, message: ContactMessage): Mail = Mail(
        to = settings.contactTo,
        subject = SUBJECT,
        text = "From: ${message.name}\nEmail: ${message.email}\n\n${message.message}",
        replyTo = message.email,
    )

    /**
     * POST /api/contact. The pipeline has checked the Content-Type, the body and then Host and
     * Origin; here come the limit, the fields, whether mail is set up, and the send.
     */
    fun route(settings: Settings, limiter: ContactLimiter, mailer: Mailer): RouteSpec = RouteSpec(
        method = "POST",
        path = "/api/contact",
        family = ErrorFamily.API,
        body = BodyKind.Json,
        needsSignIn = false,
        guard = Guard.SITE,
    ) { call ->
        val hit = limiter.hit(call.ip)
        val limited = hit.headers()
        fun reply(status: Int, body: Map<String, Any?>) = Reply(status, Reply.API_JSON, JsonWriter.bytes(body), limited)
        if (hit.blocked) {
            return@RouteSpec reply(429, obj("error" to "Too many messages. Please try again later."))
                .withHeader("Retry-After", hit.resetSeconds.toString())
        }
        val message = when (val parsed = parse(call.json)) {
            is Result.Invalid -> return@RouteSpec reply(400, parsed.body)
            is Result.Valid -> parsed.message
        }
        if (!mailer.configured) return@RouteSpec reply(503, obj("error" to "Contact delivery is not configured yet."))
        val sent = try {
            mailer.send(mail(settings, message))
        } catch (error: Exception) {
            Logs.failure("Contact message delivery failed.", error)
            return@RouteSpec reply(502, obj("error" to "Message delivery failed. Please try again later."))
        }
        if (sent == SendResult.SENT) {
            reply(202, obj("status" to "accepted"))
        } else {
            Logs.error("Contact message delivery failed.")
            reply(502, obj("error" to "Message delivery failed. Please try again later."))
        }
    }
}
