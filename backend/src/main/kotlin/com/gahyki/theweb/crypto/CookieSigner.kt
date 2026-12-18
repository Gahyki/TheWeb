package com.gahyki.theweb.crypto

import com.gahyki.theweb.text.JsUri
import com.gahyki.theweb.validation.ConstantTime
import java.util.Base64
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/** better-call's signed cookies: `encodeURIComponent(value + "." + base64(HMAC-SHA256(secret, value)))`. */
class CookieSigner(secret: String, private val compare: (String, String) -> Boolean = ConstantTime::equals) {
    private val key = SecretKeySpec(secret.toByteArray(Charsets.UTF_8), "HmacSHA256")

    fun signature(value: String): String =
        Base64.getEncoder().encodeToString(Mac.getInstance("HmacSHA256").apply { init(key) }.doFinal(NodeText.utf8(value)))

    /** The cookie's value on the wire. */
    fun sign(value: String): String = JsUri.encodeComponent("$value.${signature(value)}")

    /** The signed value of a cookie as parsed (already percent-decoded), or null when the signature is missing or wrong. */
    fun verify(cookie: String?): String? {
        if (cookie.isNullOrEmpty()) return null
        val dot = cookie.lastIndexOf('.')
        if (dot < 1) return null
        val value = cookie.substring(0, dot)
        val given = cookie.substring(dot + 1)
        if (given.length != 44 || !given.endsWith("=")) return null
        return if (compare(signature(value), given)) value else null
    }

    override fun toString(): String = "CookieSigner"
}
