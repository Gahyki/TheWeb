package com.gahyki.theweb.config

import com.gahyki.theweb.validation.IpText
import com.gahyki.theweb.validation.jsTrim
import java.net.URI
import java.time.Clock
import java.time.YearMonth
import java.time.ZoneId
import java.util.Locale

/** A host the Host header may name: any port when `port` is null. */
data class HostRule(val host: String, val port: Int?) {
    fun matches(host: String, port: Int?): Boolean = this.host == host && (this.port == null || this.port == port)

    override fun toString(): String = if (port == null) host else "$host:$port"
}

data class Smtp(val host: String, val port: Int, val user: String, val password: String, val from: String, val secure: Boolean) {
    override fun toString(): String = "Smtp(host=$host, port=$port, secure=$secure)"
}

data class BirthMonth(val year: Int, val month: Int)

/** Every setting, read once at start. `toString` never prints a secret. */
@ConsistentCopyVisibility
data class Settings internal constructor(
    val host: String,
    val port: Int,
    val trustProxyHops: Int,
    /** Null while sign-in is off. */
    val signIn: SignInSettings?,
    /** Why sign-in is off when some of its settings were given; null when on or simply unset. */
    val signInRefusal: String?,
    val contactRateLimit: Int,
    val contactRateLimitWindowMs: Long,
    val appOrigins: List<String>,
    val allowedHosts: List<HostRule>,
    val birthMonth: BirthMonth?,
    val timeZone: ZoneId,
    val githubUsername: String,
    val githubToken: String?,
    val smtp: Smtp?,
    val contactTo: String,
    val alertTo: String,
    /** Null while OpenID Connect is off: either variable unset or bad, or sign-in off. */
    val oidc: OidcSettings?,
    /** Why OpenID Connect is off when some of its settings were given; null when on or simply unset. */
    val oidcRefusal: String?,
) {
    fun hostAllowed(host: String, port: Int?): Boolean = allowedHosts.any { it.matches(host, port) }

    /** The line logged once the server has started: names and states only. */
    fun summary(): String {
        val parts = listOf(
            "sign-in " + if (signIn != null) "on" else "off",
            "contact mail " + if (smtp != null) "on" else "off",
            "age " + if (birthMonth != null) "on" else "off",
            "GitHub token " + if (githubToken != null) "set" else "unset",
            "OpenID Connect " + if (oidc != null) "on" else "off",
        )
        return "Started: ${parts.joinToString(", ")}."
    }

    override fun toString(): String =
        "Settings(host=$host, port=$port, trustProxyHops=$trustProxyHops, signIn=${signIn != null}, smtp=${smtp != null}, oidc=${oidc != null})"

    companion object {
        /** Node's default header block, which Tomcat's 8 KiB default would undercut. */
        const val MAX_HEADER_BYTES = 16 * 1024

        /** Node's limit on header lines, which Tomcat's default of 100 would undercut. */
        const val MAX_HEADER_LINES = 1000
        const val DEFAULT_TIME_ZONE = "America/Vancouver"
        const val DEFAULT_CONTACT_TO = "contact@gahyki.com"
        const val DEFAULT_APP_ORIGIN = "http://localhost:5173,http://127.0.0.1:5173"

        /** The settings in `env`, or a SettingError naming the first variable that stops the start. */
        fun load(env: Map<String, String>, clock: Clock = Clock.systemUTC()): Settings {
            val reading = SettingsReader.read(env, clock)
            reading.verdicts.firstOrNull { it.effect == Verdict.Effect.STOPS_START }?.let { throw SettingError(it.reason!!) }
            return reading.settings!!
        }
    }
}

/** One variable's verdict, never its value. */
data class Verdict(val name: String, val state: State, val reason: String? = null, val effect: Effect? = null) {
    enum class State { OK, UNSET, REFUSED }

    enum class Effect { SIGN_IN_OFF, OIDC_OFF, STOPS_START }

    override fun toString(): String = when (state) {
        State.OK -> "$name: ok"
        State.UNSET -> "$name: unset"
        State.REFUSED -> "$name: refused: $reason"
    }
}

class Reading(val settings: Settings?, val verdicts: List<Verdict>)

object SettingsReader {
    /** Every variable the server reads, in the order settings:check prints them. */
    val NAMES = listOf(
        "HOST", "PORT", "API_PORT", "TRUST_PROXY_HOPS", "VERCEL", "ALLOWED_HOSTS", "APP_ORIGIN",
        "CONTACT_RATE_LIMIT", "CONTACT_RATE_LIMIT_WINDOW_MS",
        "PROFILE_BIRTH_YEAR", "PROFILE_BIRTH_MONTH", "PROFILE_TIME_ZONE",
        "GITHUB_USERNAME", "GITHUB_TOKEN",
        "SMTP_HOST", "SMTP_PORT", "SMTP_SECURE", "SMTP_USER", "SMTP_PASSWORD", "CONTACT_FROM", "CONTACT_TO", "ALERT_TO",
        "BETTER_AUTH_URL", "BETTER_AUTH_SECRET", "DATABASE_URL", "AUTH_OWNER_EMAIL",
        "BETTER_AUTH_SECRETS", "BETTER_AUTH_TRUSTED_ORIGINS",
        "OIDC_SIGNING_KEY", "OIDC_CLIENTS",
    )
    private val SIGN_IN_NAMES = AuthSettings.NAMES + listOf("BETTER_AUTH_SECRETS", "BETTER_AUTH_TRUSTED_ORIGINS")
    private val DIGITS = Regex("[0-9]+")
    private val YEAR = Regex("[0-9]{4}")
    private val MONTH = Regex("[0-9]{1,2}")
    private val GITHUB_USER = Regex("[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}")
    private val HOST_ENTRY = Regex("([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?|\\[[0-9a-f:.]+])(?::([0-9]{1,5}))?")
    private val LOOPBACK_HOSTS = setOf("127.0.0.1", "::1", "localhost")
    private const val REPLACEMENT = '\ufffd'

    fun read(env: Map<String, String>, clock: Clock): Reading = Reader(env, clock).read()

    fun isLoopback(host: String): Boolean = host in LOOPBACK_HOSTS || IpText.isLoopbackV4(host)

    /** Why a value holding U+FFFD is refused: the JDK reads the environment in the process's locale. */
    fun garbledReason(name: String) = "$name holds U+FFFD, a character that didn't decode; run with a UTF-8 locale (LANG=C.UTF-8)."

    private class Reader(val env: Map<String, String>, val clock: Clock) {
        val verdicts = linkedMapOf<String, Verdict>()

        fun ok(name: String) {
            verdicts.putIfAbsent(name, Verdict(name, if (env[name] == null) Verdict.State.UNSET else Verdict.State.OK))
        }

        fun stop(name: String, reason: String) {
            verdicts[name] = Verdict(name, Verdict.State.REFUSED, reason, Verdict.Effect.STOPS_START)
        }

        fun off(name: String, reason: String) {
            verdicts[name] = Verdict(name, Verdict.State.REFUSED, reason, Verdict.Effect.SIGN_IN_OFF)
        }

        fun oidcOff(name: String, reason: String) {
            verdicts[name] = Verdict(name, Verdict.State.REFUSED, reason, Verdict.Effect.OIDC_OFF)
        }

        /** A value that lost a character on its way in: the JDK reads the environment in the process's locale. */
        fun garbled(name: String): Boolean = env[name]?.contains(REPLACEMENT) == true

        /** Plain decimal, from `minimum` to Int.MAX_VALUE; unset or empty gives `fallback`. */
        fun integer(name: String, fallback: Long, minimum: Long): Long {
            if (verdicts[name] != null) return fallback
            val value = env[name]
            if (value.isNullOrEmpty()) return fallback.also { ok(name) }
            val error = "$name must be an integer greater than or equal to $minimum."
            if (!DIGITS.matches(value) || value.length > 10) return fallback.also { stop(name, error) }
            val parsed = value.toLong()
            if (parsed < minimum || parsed > Int.MAX_VALUE) return fallback.also { stop(name, error) }
            ok(name)
            return parsed
        }

        fun read(): Reading {
            for (name in NAMES) {
                if (garbled(name)) {
                    when (name) {
                        in SIGN_IN_NAMES -> off(name, garbledReason(name))
                        in OidcSettings.NAMES -> oidcOff(name, garbledReason(name))
                        else -> stop(name, garbledReason(name))
                    }
                }
            }

            val host = env["HOST"] ?: "127.0.0.1"
            if (verdicts["HOST"] == null) {
                when {
                    host.isEmpty() -> stop("HOST", "HOST must not be empty; unset it for 127.0.0.1.")
                    host != "localhost" && !IpText.isLiteral(host) -> stop("HOST", "HOST must be an IP address or localhost.")
                    else -> ok("HOST")
                }
            }

            val port = readPort()
            val vercel = !env["VERCEL"].isNullOrEmpty()
            ok("VERCEL")
            val hops = integer("TRUST_PROXY_HOPS", if (vercel) 1 else 0, 0)
            val windowMs = integer("CONTACT_RATE_LIMIT_WINDOW_MS", 15 * 60 * 1000, 1)
            val contactLimit = integer("CONTACT_RATE_LIMIT", 5, 1)

            val appOrigins = (env["APP_ORIGIN"] ?: Settings.DEFAULT_APP_ORIGIN).split(',').map { it.jsTrim() }.filter { it.isNotEmpty() }
            ok("APP_ORIGIN")

            val (birthMonth, zone) = readProfile()
            val githubUsername = env["GITHUB_USERNAME"] ?: "Gahyki"
            if (verdicts["GITHUB_USERNAME"] == null) {
                if (GITHUB_USER.matches(githubUsername)) ok("GITHUB_USERNAME") else stop("GITHUB_USERNAME", "GITHUB_USERNAME must be a GitHub user name.")
            }
            val githubToken = readGithubToken()

            val smtp = readSmtp()
            val contactTo = env["CONTACT_TO"]?.jsTrim()?.ifEmpty { null } ?: Settings.DEFAULT_CONTACT_TO
            val alertTo = env["ALERT_TO"]?.jsTrim()?.ifEmpty { null } ?: contactTo
            for (name in listOf("CONTACT_TO", "ALERT_TO")) {
                env[name]?.jsTrim()?.ifEmpty { null }?.let { mailAddress(name, it) }
                ok(name)
            }

            val (signIn, signInRefusal) = readSignIn()
            val (oidc, oidcRefusal) = readOidc(signIn)
            val allowedHosts = readAllowedHosts(signIn, appOrigins)

            val ordered = NAMES.map { verdicts[it] ?: Verdict(it, if (env[it] == null) Verdict.State.UNSET else Verdict.State.OK) }
            val stops = ordered.any { it.effect == Verdict.Effect.STOPS_START }
            val settings = if (stops) null else Settings(
                host = host,
                port = port,
                trustProxyHops = hops.toInt(),
                signIn = signIn,
                signInRefusal = signInRefusal,
                contactRateLimit = contactLimit.toInt(),
                contactRateLimitWindowMs = windowMs,
                appOrigins = appOrigins,
                allowedHosts = allowedHosts,
                birthMonth = birthMonth,
                timeZone = zone,
                githubUsername = githubUsername,
                githubToken = githubToken,
                smtp = smtp,
                contactTo = contactTo,
                alertTo = alertTo,
                oidc = oidc,
                oidcRefusal = oidcRefusal,
            )
            return Reading(settings, ordered)
        }

        fun readPort(): Int {
            val message = "PORT or API_PORT must be a valid TCP port."
            val name = if (env["PORT"] != null) "PORT" else if (env["API_PORT"] != null) "API_PORT" else null
            ok(if (name == "PORT") "API_PORT" else "PORT")
            if (name == null) return 3001
            if (verdicts[name] != null) return 0
            val value = env[name]!!
            if (!DIGITS.matches(value) || value.length > 5 || value.toInt() !in 1..65535) {
                stop(name, message)
                return 0
            }
            ok(name)
            return value.toInt()
        }

        fun readProfile(): Pair<BirthMonth?, ZoneId> {
            val zoneName = env["PROFILE_TIME_ZONE"] ?: Settings.DEFAULT_TIME_ZONE
            var zone = ZoneId.of("UTC")
            if (verdicts["PROFILE_TIME_ZONE"] == null) {
                if (zoneName in ZoneId.getAvailableZoneIds()) {
                    zone = ZoneId.of(zoneName)
                    ok("PROFILE_TIME_ZONE")
                } else {
                    stop("PROFILE_TIME_ZONE", "PROFILE_TIME_ZONE must be a time zone ID such as ${Settings.DEFAULT_TIME_ZONE}.")
                }
            }
            if (verdicts["PROFILE_BIRTH_YEAR"] != null || verdicts["PROFILE_BIRTH_MONTH"] != null) return null to zone
            val year = env["PROFILE_BIRTH_YEAR"].orEmpty()
            val month = env["PROFILE_BIRTH_MONTH"].orEmpty()
            ok("PROFILE_BIRTH_YEAR")
            ok("PROFILE_BIRTH_MONTH")
            if (year.isEmpty() && month.isEmpty()) return null to zone
            val format = "PROFILE_BIRTH_YEAR and PROFILE_BIRTH_MONTH must be set as a four-digit year and month."
            val range = "PROFILE_BIRTH_YEAR and PROFILE_BIRTH_MONTH must be a valid past year and month."
            val name = if (!YEAR.matches(year)) "PROFILE_BIRTH_YEAR" else "PROFILE_BIRTH_MONTH"
            if (!YEAR.matches(year) || !MONTH.matches(month)) {
                stop(name, format)
                return null to zone
            }
            val birth = BirthMonth(year.toInt(), month.toInt())
            val now = YearMonth.now(clock.withZone(zone))
            if (birth.year < 1900 || birth.month !in 1..12 || YearMonth.of(birth.year, birth.month) > now) {
                stop(if (birth.month !in 1..12) "PROFILE_BIRTH_MONTH" else "PROFILE_BIRTH_YEAR", range)
                return null to zone
            }
            return birth to zone
        }

        /**
         * Tab, LF, CR and space trimmed at either end (fetch trimmed `Bearer <token>`, so only the
         * token's end), then visible ASCII only.
         */
        fun readGithubToken(): String? {
            if (verdicts["GITHUB_TOKEN"] != null) return null
            val value = env["GITHUB_TOKEN"]
            if (value.isNullOrEmpty()) {
                ok("GITHUB_TOKEN")
                return null
            }
            val token = value.trim { it == '\t' || it == '\n' || it == '\r' || it == ' ' }
            if (token.isEmpty() || !token.all { it in '!'..'~' }) {
                stop("GITHUB_TOKEN", "GITHUB_TOKEN must be a GitHub token: visible ASCII, with no spaces or control characters inside.")
                return null
            }
            ok("GITHUB_TOKEN")
            return token
        }

        /** The mailer's own parse, so a list or a group that every send would refuse stops the start instead. */
        fun mailAddress(name: String, value: String) {
            if (verdicts[name] != null) return
            if (MailAddress.isSingle(value)) ok(name) else stop(name, "$name must be one email address, such as ${Settings.DEFAULT_CONTACT_TO}; a list or a group isn't sent to.")
        }

        fun readSmtp(): Smtp? {
            val names = listOf("SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASSWORD", "CONTACT_FROM")
            env["CONTACT_FROM"]?.ifEmpty { null }?.let { mailAddress("CONTACT_FROM", it) }
            for (name in names + "SMTP_SECURE") ok(name)
            if (names.any { env[it].isNullOrEmpty() } || names.any { verdicts[it]?.state == Verdict.State.REFUSED }) return null
            val value = env["SMTP_PORT"]!!
            if (!DIGITS.matches(value) || value.length > 5 || value.toInt() !in 1..65535) {
                stop("SMTP_PORT", "SMTP_PORT must be a valid TCP port.")
                return null
            }
            val port = value.toInt()
            return Smtp(env["SMTP_HOST"]!!, port, env["SMTP_USER"]!!, env["SMTP_PASSWORD"]!!, env["CONTACT_FROM"]!!, env["SMTP_SECURE"] == "true" || port == 465)
        }

        fun readSignIn(): Pair<SignInSettings?, String?> {
            val garbledName = SIGN_IN_NAMES.firstOrNull { garbled(it) }
            if (garbledName != null) {
                for (name in SIGN_IN_NAMES) ok(name)
                return null to garbledReason(garbledName)
            }
            for (extra in listOf("BETTER_AUTH_SECRETS", "BETTER_AUTH_TRUSTED_ORIGINS")) {
                if (!env[extra].isNullOrEmpty()) {
                    off(extra, "$extra is set; unset it. Sign-in uses only BETTER_AUTH_SECRET and BETTER_AUTH_URL.")
                } else {
                    ok(extra)
                }
            }
            val present = AuthSettings.NAMES.filter { !env[it].isNullOrEmpty() }
            val missing = AuthSettings.NAMES.filter { env[it].isNullOrEmpty() }
            val extraRefusal = listOf("BETTER_AUTH_SECRETS", "BETTER_AUTH_TRUSTED_ORIGINS").firstNotNullOfOrNull { verdicts[it]?.reason }
            if (present.isEmpty()) {
                for (name in AuthSettings.NAMES) ok(name)
                return null to extraRefusal
            }
            if (missing.isNotEmpty()) {
                val reason = "Missing ${missing.joinToString(", ")}."
                for (name in missing) off(name, reason)
                for (name in present) ok(name)
                return null to reason
            }
            val failures = linkedMapOf<String, String>()
            fun <T> attempt(name: String, parse: (String) -> T): T? = try {
                parse(env[name]!!).also { ok(name) }
            } catch (error: SettingError) {
                failures[name] = error.message!!
                off(name, error.message!!)
                null
            }
            val baseUrl = attempt("BETTER_AUTH_URL", AuthSettings::parseBaseUrl)
            val secret = attempt("BETTER_AUTH_SECRET", AuthSettings::parseSecret)
            val database = attempt("DATABASE_URL") { AuthSettings.parseDatabaseUrl(it) }
            val owner = attempt("AUTH_OWNER_EMAIL", AuthSettings::parseOwnerEmail)
            if (failures.isNotEmpty()) return null to failures.values.first()
            if (extraRefusal != null) return null to extraRefusal
            return SignInSettings(baseUrl!!, secret!!, database!!, owner!!) to null
        }

        /**
         * Both OpenID Connect settings or neither, like sign-in's, but a bad one turns only OpenID
         * Connect off. It also needs sign-in on, since its routes read sessions. A value of only
         * whitespace counts as unset, as an empty one does: a paste that didn't take.
         */
        fun readOidc(signIn: SignInSettings?): Pair<OidcSettings?, String?> {
            val names = OidcSettings.NAMES
            val present = names.filter { !env[it]?.jsTrim().isNullOrEmpty() }
            val missing = names - present.toSet()
            val garbledName = names.firstOrNull { garbled(it) }
            if (garbledName != null) {
                for (name in missing) verdicts[name] = Verdict(name, Verdict.State.UNSET)
                for (name in present) ok(name)
                return null to garbledReason(garbledName)
            }
            if (present.isEmpty()) {
                for (name in names) verdicts[name] = Verdict(name, Verdict.State.UNSET)
                return null to null
            }
            if (missing.isNotEmpty()) {
                val reason = "Missing ${missing.joinToString(", ")}."
                for (name in missing) oidcOff(name, reason)
                for (name in present) ok(name)
                return null to reason
            }
            val baseUrl = signIn?.baseUrl ?: try {
                AuthSettings.parseBaseUrl(env["BETTER_AUTH_URL"].orEmpty())
            } catch (_: SettingError) {
                null
            }
            val failures = ArrayList<String>()
            fun <T> attempt(name: String, parse: (String) -> T): T? = try {
                parse(env[name]!!).also { ok(name) }
            } catch (error: SettingError) {
                failures.add(error.message!!)
                oidcOff(name, error.message!!)
                null
            }
            val key = attempt("OIDC_SIGNING_KEY", OidcSettings::parseSigningKey)
            val clients = attempt("OIDC_CLIENTS") { OidcSettings.parseClients(it, baseUrl?.startsWith("http://") == true) }
            if (failures.isNotEmpty()) return null to failures.first()
            if (signIn == null) return null to "It needs sign-in, which is off."
            return OidcSettings(signIn.baseUrl + OidcSettings.ISSUER_PATH, key!!, clients!!) to null
        }

        fun readAllowedHosts(signIn: SignInSettings?, appOrigins: List<String>): List<HostRule> {
            val value = env["ALLOWED_HOSTS"]
            if (verdicts["ALLOWED_HOSTS"] != null) return emptyList()
            if (value.isNullOrBlank()) {
                ok("ALLOWED_HOSTS")
                val hosts = linkedSetOf<String>()
                signIn?.let { hosts.add(it.host) }
                for (origin in appOrigins) {
                    val host = try {
                        URI(origin).host?.lowercase(Locale.ROOT)
                    } catch (_: Exception) {
                        null
                    }
                    if (host != null) hosts.add(host)
                }
                return hosts.map { HostRule(it, null) }
            }
            val rules = ArrayList<HostRule>()
            for (entry in value.split(',').map { it.jsTrim() }.filter { it.isNotEmpty() }) {
                val match = HOST_ENTRY.matchEntire(entry)
                val port = match?.groupValues?.get(2)?.ifEmpty { null }?.toInt()
                if (match == null || (port != null && port !in 1..65535)) {
                    stop("ALLOWED_HOSTS", "ALLOWED_HOSTS must list lowercase host names, each with an optional :port.")
                    return emptyList()
                }
                rules.add(HostRule(match.groupValues[1], port))
            }
            ok("ALLOWED_HOSTS")
            return rules
        }
    }
}

/** Reads `.env`: plain NAME=value lines, the way dotenv read them for local runs. */
object DotEnv {
    private val LINE = Regex("\\s*(?:export\\s+)?([A-Za-z_][A-Za-z0-9_]*)\\s*=(.*)")

    fun parse(text: String): Map<String, String> {
        val out = linkedMapOf<String, String>()
        for (line in text.split('\n')) {
            val trimmed = line.removeSuffix("\r")
            if (trimmed.isBlank() || trimmed.trimStart().startsWith("#")) continue
            val match = LINE.matchEntire(trimmed) ?: continue
            var value = match.groupValues[2].trim()
            val quoted = value.length >= 2 && (value[0] == '"' || value[0] == '\'') && value.last() == value[0]
            value = if (quoted) value.substring(1, value.length - 1) else value.substringBefore('#').trim()
            out.putIfAbsent(match.groupValues[1], value)
        }
        return out
    }

    /**
     * The environment plus `.env`'s values for names the environment lacks. Read only when HOST
     * is unset or loopback; a `.env` HOST that isn't loopback is refused.
     */
    fun merge(env: Map<String, String>, dotEnv: String?): Map<String, String> {
        if (dotEnv == null) return env
        val host = env["HOST"]
        if (host != null && !SettingsReader.isLoopback(host)) return env
        val file = parse(dotEnv)
        val fileHost = file["HOST"]
        if (host == null && fileHost != null && !SettingsReader.isLoopback(fileHost)) {
            throw SettingError(".env sets HOST to an address that isn't loopback; set HOST in the environment instead.")
        }
        val merged = LinkedHashMap(file)
        merged.putAll(env)
        return merged
    }
}
