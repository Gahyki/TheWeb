package com.gahyki.theweb.config

import com.gahyki.theweb.validation.Email
import com.gahyki.theweb.validation.jsTrim
import java.net.URI
import java.net.URISyntaxException
import java.net.URLDecoder
import java.util.Locale

class SettingError(message: String) : RuntimeException(message)

/** The four sign-in settings, checked with today's rules and messages. */
data class SignInSettings(
    /** BETTER_AUTH_URL's origin, e.g. `https://app.gahyki.com`. */
    val baseUrl: String,
    val secret: String,
    val database: DatabaseUrl,
    val ownerEmail: String,
) {
    val secureCookies: Boolean get() = baseUrl.startsWith("https://")
    val cookiePrefix: String get() = if (secureCookies) "__Secure-" else ""
    val host: String get() = URI(baseUrl).host.lowercase(Locale.ROOT)

    override fun toString(): String = "SignInSettings(baseUrl=$baseUrl, ownerEmail set)"
}

/** DATABASE_URL as a JDBC URL and properties; the password never prints. */
data class DatabaseUrl(
    val host: String,
    val port: Int,
    val database: String,
    val user: String?,
    val password: String?,
    val loopback: Boolean,
    /** pgjdbc properties besides user and password. */
    val properties: Map<String, String>,
) {
    val jdbcUrl: String get() = "jdbc:postgresql://$host:$port/${java.net.URLEncoder.encode(database, Charsets.UTF_8).replace("+", "%20")}"

    override fun toString(): String = "DatabaseUrl(host=$host, port=$port)"
}

object AuthSettings {
    val NAMES = listOf("BETTER_AUTH_URL", "BETTER_AUTH_SECRET", "DATABASE_URL", "AUTH_OWNER_EMAIL")
    private val LOOPBACK = setOf("localhost", "127.0.0.1", "[::1]")
    private const val LIBRARY_SECRET = "better-auth-secret-12345678901234567890"
    private const val MIN_SECRET = 32
    private val ALLOWED_QUERY = setOf("sslmode", "channel_binding")
    private val HOST_NAME = Regex("[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*")
    private val IPV6_LITERAL = Regex("\\[[0-9A-Fa-f:.]+]")

    fun parseBaseUrl(value: String): String {
        val uri = try {
            URI(value)
        } catch (_: URISyntaxException) {
            throw SettingError("BETTER_AUTH_URL must be an absolute URL.")
        }
        val scheme = uri.scheme?.lowercase(Locale.ROOT)
        val host = uri.host?.lowercase(Locale.ROOT)
        if (scheme == null || host == null || !(HOST_NAME.matches(host) || IPV6_LITERAL.matches(host))) {
            throw SettingError("BETTER_AUTH_URL must be an absolute URL.")
        }
        val local = host in LOOPBACK || host.endsWith(".localhost")
        if (scheme != "https" && !(scheme == "http" && local)) {
            throw SettingError("BETTER_AUTH_URL must use https (http is allowed only for localhost and *.localhost).")
        }
        val path = uri.rawPath ?: ""
        if ((path != "" && path != "/") || uri.rawQuery != null || uri.rawFragment != null || uri.rawUserInfo != null) {
            throw SettingError("BETTER_AUTH_URL must be a bare origin, e.g. https://example.com.")
        }
        val defaultPort = if (scheme == "https") 443 else 80
        val port = if (uri.port == -1 || uri.port == defaultPort) "" else ":${uri.port}"
        return "$scheme://$host$port"
    }

    fun parseSecret(value: String): String {
        if (value.length < MIN_SECRET || value == LIBRARY_SECRET) {
            throw SettingError("BETTER_AUTH_SECRET must be a random value of at least $MIN_SECRET characters.")
        }
        return value
    }

    /** Postgres with verified TLS unless it is this machine; only sslmode and channel_binding may be set. */
    fun parseDatabaseUrl(value: String, name: String = "DATABASE_URL"): DatabaseUrl {
        val bad = "$name must be a postgres:// connection string."
        val uri = try {
            URI(value)
        } catch (_: URISyntaxException) {
            throw SettingError(bad)
        }
        val scheme = uri.scheme?.lowercase(Locale.ROOT)
        if (scheme != "postgres" && scheme != "postgresql") throw SettingError(bad)
        val host = uri.host?.lowercase(Locale.ROOT) ?: throw SettingError(bad)
        if (!(HOST_NAME.matches(host) || IPV6_LITERAL.matches(host))) throw SettingError(bad)
        val query = parseQuery(uri.rawQuery) ?: throw SettingError(bad)
        if (query.keys.any { it in setOf("host", "hostaddr", "port") }) {
            throw SettingError("$name must give the host and port in the URL itself, not as query parameters.")
        }
        if (query.keys.any { it !in ALLOWED_QUERY }) {
            throw SettingError("$name may set only the query parameters sslmode and channel_binding.")
        }
        if (uri.rawFragment != null) throw SettingError(bad)
        val loopback = host in LOOPBACK
        val properties = linkedMapOf<String, String>()
        val sslmode = query["sslmode"]
        if (loopback) {
            properties["sslmode"] = sslmode ?: "disable"
        } else {
            if (sslmode != "require" && sslmode != "verify-full") {
                throw SettingError("$name must set sslmode=verify-full (or require) for a remote database.")
            }
            properties["sslmode"] = "verify-full"
            // The JDK's trust store, not ~/.postgresql/root.crt.
            properties["sslfactory"] = "org.postgresql.ssl.DefaultJavaSSLFactory"
        }
        query["channel_binding"]?.let { mode ->
            if (mode !in setOf("disable", "prefer", "require")) throw SettingError("$name has a channel_binding pgjdbc doesn't know.")
            properties["channelBinding"] = mode
        }
        // Safe behind a transaction-mode pooler such as Neon's.
        properties["prepareThreshold"] = "0"
        // pgjdbc's default (true) puts "Failing row contains (...)" into exception messages, and so into logs.
        properties["logServerErrorDetail"] = "false"
        properties["connectTimeout"] = "5"
        val (user, password) = userInfo(uri.rawUserInfo) ?: throw SettingError(bad)
        val database = decode(uri.rawPath?.removePrefix("/") ?: "") ?: throw SettingError(bad)
        val port = if (uri.port == -1) 5432 else uri.port
        return DatabaseUrl(host, port, database, user, password, loopback, properties)
    }

    fun parseOwnerEmail(value: String): String {
        val email = value.jsTrim().lowercase(Locale.ROOT)
        if (!Email.isAccountEmail(email)) throw SettingError("AUTH_OWNER_EMAIL must be an email address.")
        return email
    }

    private fun parseQuery(raw: String?): Map<String, String>? {
        if (raw.isNullOrEmpty()) return emptyMap()
        val out = linkedMapOf<String, String>()
        for (part in raw.split('&')) {
            if (part.isEmpty()) continue
            val eq = part.indexOf('=')
            val key = decode(if (eq < 0) part else part.substring(0, eq)) ?: return null
            val value = decode(if (eq < 0) "" else part.substring(eq + 1)) ?: return null
            if (key in out) return null
            out[key] = value
        }
        return out
    }

    private fun userInfo(raw: String?): Pair<String?, String?>? {
        if (raw == null) return null to null
        val colon = raw.indexOf(':')
        val user = decode(if (colon < 0) raw else raw.substring(0, colon)) ?: return null
        val password = if (colon < 0) null else decode(raw.substring(colon + 1)) ?: return null
        return user.ifEmpty { null } to password
    }

    private fun decode(text: String): String? = try {
        URLDecoder.decode(text.replace("+", "%2B"), Charsets.UTF_8)
    } catch (_: IllegalArgumentException) {
        null
    }
}
