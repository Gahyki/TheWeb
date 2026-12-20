package com.gahyki.theweb.support

import com.gahyki.theweb.config.OidcSettings
import com.gahyki.theweb.crypto.SigningKey
import com.gahyki.theweb.json.JsonWriter
import com.gahyki.theweb.json.obj
import java.util.Base64

/** OpenID Connect settings for tests: one RSA key for the whole run, made up client secrets. */
object TestKeys {
    val signing: SigningKey by lazy { SigningKey.generate() }

    /** A secret of the shape oidc:client makes. */
    fun secret(seed: String): String = SigningKey.base64Url(OidcSettings.sha256("test secret $seed"))

    fun pem(der: ByteArray): String = "-----BEGIN PRIVATE KEY-----\n${Base64.getEncoder().encodeToString(der).chunked(64).joinToString("\n")}\n-----END PRIVATE KEY-----\n"

    /** OIDC_CLIENTS for `id`s, each with the redirect `<base>/<id>/callback` and the secret `secret(id)`. */
    fun clients(base: String, vararg ids: String): String = JsonWriter.write(
        ids.map { id -> obj("id" to id, "redirectUris" to listOf("$base/$id/callback"), "secretSha256" to listOf(OidcSettings.secretHash(secret(id)))) },
    )

    fun env(base: String, vararg ids: String): Map<String, String> = mapOf("OIDC_SIGNING_KEY" to signing.pem(), "OIDC_CLIENTS" to clients(base, *ids))
}
