package com.gahyki.theweb.oidc

import com.gahyki.theweb.crypto.SigningKey
import com.gahyki.theweb.json.JsonWriter
import com.gahyki.theweb.json.obj
import java.time.Instant

/** Compact JWS signed with RS256: the ID token's only form. */
object Jws {
    /** The header exactly `{"alg":"RS256","kid":<kid>,"typ":"JWT"}`, then the claims in their order. Times go in as epoch seconds. */
    fun sign(key: SigningKey, claims: Map<String, Any?>): String {
        require(claims.values.none { it is Instant }) { "Claims carry times as epoch seconds." }
        val header = JsonWriter.bytes(obj("alg" to "RS256", "kid" to key.kid, "typ" to "JWT"))
        val input = SigningKey.base64Url(header) + "." + SigningKey.base64Url(JsonWriter.bytes(claims))
        return input + "." + SigningKey.base64Url(key.sign(input.toByteArray(Charsets.US_ASCII)))
    }
}
