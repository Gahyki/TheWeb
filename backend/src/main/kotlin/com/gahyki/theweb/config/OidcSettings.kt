package com.gahyki.theweb.config

import com.gahyki.theweb.crypto.KeyRefused
import com.gahyki.theweb.crypto.SigningKey
import com.gahyki.theweb.json.JsonArray
import com.gahyki.theweb.json.JsonObject
import com.gahyki.theweb.json.JsonRefused
import com.gahyki.theweb.json.JsonString
import com.gahyki.theweb.json.JsonValue
import com.gahyki.theweb.json.StrictJson
import java.net.URI
import java.net.URISyntaxException
import java.security.MessageDigest
import java.util.Base64
import java.util.Locale

/** A client from OIDC_CLIENTS: a server-side web app that signs in with client_secret_basic and PKCE. */
class OidcClient(val id: String, val redirectUris: List<String>, private val secretHashes: List<ByteArray>) {
    /** The secret's SHA-256 against every configured hash, each compared in constant time. */
    fun secretMatches(secret: String): Boolean {
        val hash = OidcSettings.sha256(secret)
        var found = false
        for (expected in secretHashes) {
            if (MessageDigest.isEqual(expected, hash)) found = true
        }
        return found
    }

    override fun toString(): String = "OidcClient(id=$id)"
}

/** The OpenID Connect provider's settings, present only while sign-in is on. */
class OidcSettings(
    /** BETTER_AUTH_URL's origin plus `/api/oauth2`, never the request's Host. */
    val issuer: String,
    val signingKey: SigningKey,
    val clients: List<OidcClient>,
) {
    fun client(id: String): OidcClient? = clients.firstOrNull { it.id == id }

    override fun toString(): String = "OidcSettings(issuer=$issuer, kid=${signingKey.kid}, clients=${clients.size})"

    companion object {
        val NAMES = listOf("OIDC_SIGNING_KEY", "OIDC_CLIENTS")
        const val ISSUER_PATH = "/api/oauth2"
        val CLIENT_ID = Regex("[a-z][a-z0-9-]{0,31}")

        /** What oidc:client makes: base64url, which form-encoding leaves unchanged. */
        val CLIENT_SECRET = Regex("[A-Za-z0-9_-]{43,}")
        private val HASH = Regex("[A-Za-z0-9_-]{43}")
        private const val MAX_CLIENTS = 10
        private const val MAX_REDIRECTS = 5
        private const val MAX_SECRETS = 2
        private const val MAX_URI = 512
        private const val SHAPE = "OIDC_CLIENTS must be a JSON array of 1 to $MAX_CLIENTS objects, each with exactly id, redirectUris and secretSha256."
        private val LOOPBACK = setOf("localhost", "127.0.0.1", "[::1]")

        fun parseSigningKey(value: String): SigningKey = try {
            SigningKey.parsePem(value)
        } catch (error: KeyRefused) {
            throw SettingError("OIDC_SIGNING_KEY ${error.message}")
        }

        /** `localHttp`: BETTER_AUTH_URL is itself http on a loopback or *.localhost host, so http redirect URIs may be too. */
        fun parseClients(value: String, localHttp: Boolean): List<OidcClient> {
            val root = try {
                StrictJson.parse(value)
            } catch (_: JsonRefused) {
                throw SettingError(SHAPE)
            }
            val items = (root as? JsonArray)?.items ?: throw SettingError(SHAPE)
            if (items.size !in 1..MAX_CLIENTS) throw SettingError(SHAPE)
            val clients = items.mapIndexed { index, item ->
                val at = "OIDC_CLIENTS client ${index + 1}"
                val fields = (item as? JsonObject)?.fields ?: throw SettingError(SHAPE)
                if (fields.keys != setOf("id", "redirectUris", "secretSha256")) throw SettingError(SHAPE)
                val id = (fields["id"] as? JsonString)?.value?.takeIf { CLIENT_ID.matches(it) }
                    ?: throw SettingError("$at: id must match ^[a-z][a-z0-9-]{0,31}$.")
                val uris = distinctStrings(fields["redirectUris"], MAX_REDIRECTS)
                    ?: throw SettingError("$at: redirectUris must be 1 to $MAX_REDIRECTS different URLs.")
                for (uri in uris) redirectRefusal(uri, localHttp)?.let { throw SettingError("$at: $it") }
                val hashes = distinctStrings(fields["secretSha256"], MAX_SECRETS)?.map(::hashBytes)
                if (hashes == null || hashes.any { it == null }) {
                    throw SettingError("$at: secretSha256 must be 1 or $MAX_SECRETS different base64url SHA-256 hashes of 43 characters.")
                }
                OidcClient(id, uris, hashes.map { it!! })
            }
            if (clients.map { it.id }.toSet().size != clients.size) throw SettingError("OIDC_CLIENTS: each client needs its own id.")
            return clients
        }

        fun sha256(secret: String): ByteArray = MessageDigest.getInstance("SHA-256").digest(secret.toByteArray(Charsets.UTF_8))

        /** The secretSha256 entry for a secret. */
        fun secretHash(secret: String): String = Base64.getUrlEncoder().withoutPadding().encodeToString(sha256(secret))

        private fun distinctStrings(value: JsonValue?, max: Int): List<String>? {
            val items = (value as? JsonArray)?.items ?: return null
            if (items.size !in 1..max) return null
            val strings = items.map { (it as? JsonString)?.value ?: return null }
            return strings.takeIf { it.toSet().size == it.size }
        }

        private fun hashBytes(text: String): ByteArray? {
            if (!HASH.matches(text)) return null
            val bytes = Base64.getUrlDecoder().decode(text)
            return bytes.takeIf { Base64.getUrlEncoder().withoutPadding().encodeToString(it) == text }
        }

        /** Null when `text` may be a redirect URI; it is compared exactly, so scheme and host must be lowercase. */
        private fun redirectRefusal(text: String, localHttp: Boolean): String? {
            val bad = "each redirect URI must be an absolute https URL of at most $MAX_URI characters, in lowercase scheme and host, with no fragment or user info."
            if (text.length > MAX_URI || text.any { it !in '!'..'~' }) return bad
            val uri = try {
                URI(text)
            } catch (_: URISyntaxException) {
                return bad
            }
            val scheme = uri.scheme
            val host = uri.host
            if (uri.isOpaque || scheme == null || host == null || uri.rawFragment != null || uri.rawUserInfo != null) return bad
            if (scheme != scheme.lowercase(Locale.ROOT) || host != host.lowercase(Locale.ROOT)) return bad
            return when (scheme) {
                "https" -> null
                "http" -> if (localHttp && (host in LOOPBACK || host.endsWith(".localhost"))) {
                    null
                } else {
                    "an http redirect URI needs a loopback or *.localhost host, and BETTER_AUTH_URL itself http on one."
                }
                else -> bad
            }
        }
    }
}
