package com.gahyki.theweb.registration

import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.json.JsonNumber
import com.gahyki.theweb.json.JsonObject
import com.gahyki.theweb.json.JsonRefused
import com.gahyki.theweb.json.JsonString
import com.gahyki.theweb.json.JsonValue
import com.gahyki.theweb.json.JsonWriter
import com.gahyki.theweb.json.StrictJson
import com.gahyki.theweb.json.obj
import java.security.MessageDigest
import java.util.Base64

/** The pending TOTP setup, encrypted the way the twoFactor row stores it. */
data class InviteSetup(val secret: String, val backupCodes: String) {
    override fun toString(): String = "InviteSetup"
}

/**
 * A verification row's value for an invite, as the TypeScript backend wrote it. The key order and
 * the lack of spaces matter: open invites are found by the prefix `{"kind":"invite",`.
 */
data class InviteRecord(val email: String, val role: Role, val createdAt: Long, val wrongCodes: Long, val setup: InviteSetup? = null) {
    init {
        require(role in Role.INVITABLE) { "An invite is for a member or premium account." }
    }

    fun serialize(): String {
        val value = linkedMapOf<String, Any?>("kind" to "invite", "email" to email, "role" to role.wire, "createdAt" to createdAt, "wrongCodes" to wrongCodes)
        if (setup != null) value["setup"] = obj("secret" to setup.secret, "backupCodes" to setup.backupCodes)
        return JsonWriter.write(value)
    }

    override fun toString(): String = "InviteRecord(role=$role, wrongCodes=$wrongCodes, started=${setup != null})"

    companion object {
        const val VALUE_PREFIX = "{\"kind\":\"invite\","
        private const val IDENTIFIER_PREFIX = "invite:"
        private const val MAX_SAFE_INTEGER = 9007199254740991.0

        /** The identifier Better Auth stores: base64url, no padding, of SHA-256 over `invite:<token>`. */
        fun hashedIdentifier(token: String): String = Base64.getUrlEncoder().withoutPadding()
            .encodeToString(MessageDigest.getInstance("SHA-256").digest(plainIdentifier(token).toByteArray(Charsets.UTF_8)))

        /** The identifier before hashing, which Better Auth also looks under. */
        fun plainIdentifier(token: String): String = IDENTIFIER_PREFIX + token

        /**
         * parseInvite's rules: a missing role is a member's; role null, "owner" or anything else is
         * no invite; createdAt and wrongCodes must be safe integers; a setup must hold two strings;
         * other keys are dropped. Null for anything that isn't an invite.
         */
        fun parse(value: String): InviteRecord? {
            val root = try {
                StrictJson.parse(value)
            } catch (_: JsonRefused) {
                return null
            } as? JsonObject ?: return null
            if ((root["kind"] as? JsonString)?.value != "invite") return null
            val email = (root["email"] as? JsonString)?.value ?: return null
            val role = when (val given = root["role"]) {
                null -> Role.MEMBER
                is JsonString -> Role.parse(given.value)?.takeIf { it in Role.INVITABLE } ?: return null
                else -> return null
            }
            val createdAt = safeInteger(root["createdAt"]) ?: return null
            val wrongCodes = safeInteger(root["wrongCodes"]) ?: return null
            val setup = when (val given = root["setup"]) {
                null -> null
                is JsonObject -> {
                    val secret = (given["secret"] as? JsonString)?.value ?: return null
                    val backupCodes = (given["backupCodes"] as? JsonString)?.value ?: return null
                    InviteSetup(secret, backupCodes)
                }
                else -> return null
            }
            return InviteRecord(email, role, createdAt, wrongCodes, setup)
        }

        /** Number.isSafeInteger after JSON.parse: the literal read as a double, whole, within 2^53 - 1. */
        private fun safeInteger(value: JsonValue?): Long? {
            val number = (value as? JsonNumber)?.text?.toDoubleOrNull() ?: return null
            if (!number.isFinite() || number != Math.floor(number) || Math.abs(number) > MAX_SAFE_INTEGER) return null
            return number.toLong()
        }
    }
}
