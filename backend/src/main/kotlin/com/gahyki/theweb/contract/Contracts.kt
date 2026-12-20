package com.gahyki.theweb.contract

import com.gahyki.theweb.json.JsonArray
import com.gahyki.theweb.json.JsonNumber
import com.gahyki.theweb.json.JsonObject
import com.gahyki.theweb.json.JsonString
import com.gahyki.theweb.json.JsonValue
import com.gahyki.theweb.json.StrictJson

enum class Role(val wire: String, val label: String) {
    MEMBER("member", "Member"),
    PREMIUM("premium", "Premium"),
    OWNER("owner", "Owner"),
    ;

    fun rankAtLeast(minimum: Role): Boolean = ordinal >= minimum.ordinal

    override fun toString(): String = wire

    companion object {
        /** The role with exactly this name, or null: "Owner", "admin" and null are no role. */
        fun parse(text: String?): Role? = entries.firstOrNull { it.wire == text }

        val INVITABLE: List<Role> = listOf(MEMBER, PREMIUM)
    }
}

data class AppPage(val path: String, val label: String, val description: String, val minimumRole: Role)

data class MenuItem(val href: String, val label: String, val description: String)

/** contract/app.json: what the gate serves and the SPA shares. */
class AppContract(
    val sandboxCsp: String,
    val siteCsp: String,
    val appDir: String,
    val sandboxDir: String,
    val sandboxAssets: String,
    val landingPath: String,
    val sandboxPath: String,
    val pages: List<AppPage>,
) {
    fun pageAt(path: String): AppPage? = pages.firstOrNull { it.path == path }

    /** The pages `role` may open, in order, as /api/me sends them. */
    fun menuFor(role: Role): List<MenuItem> =
        pages.filter { role.rankAtLeast(it.minimumRole) }.map { MenuItem(it.path, it.label, it.description) }

    companion object {
        val current: AppContract by lazy { parse(Contracts.read("contract/app.json")) }

        fun parse(json: JsonValue): AppContract {
            val root = json as JsonObject
            val dirs = root["buildDirs"] as JsonObject
            return AppContract(
                sandboxCsp = root.text("sandboxCsp"),
                siteCsp = root.text("siteCsp"),
                appDir = dirs.text("appDir"),
                sandboxDir = dirs.text("sandboxDir"),
                sandboxAssets = root.text("sandboxAssets"),
                landingPath = root.text("landingPath"),
                sandboxPath = root.text("sandboxPath"),
                pages = (root["appPages"] as JsonArray).items.map {
                    val page = it as JsonObject
                    AppPage(page.text("path"), page.text("label"), page.text("description"), Role.parse(page.text("minimumRole"))!!)
                },
            )
        }
    }
}

data class RegisterError(val code: String, val status: Int, val message: String)

/**
 * contract/registration.json: the register steps' codes, statuses, messages and limits, and the
 * signed-in account's own routes. Its patterns, issuer, password lengths and name length are
 * Patterns', Totp's, Passwords' and ContactText's constants; a test holds the two to the same values.
 */
class RegistrationContract(
    val inviteDays: Int,
    val inviteTtlMs: Long,
    val inviteWrongCodes: Int,
    val inviteFragment: String,
    val checkPath: String,
    val startPath: String,
    val finishPath: String,
    val nameMaxLength: Int,
    /** Under /api/auth, as the register steps are. */
    val accountNamePath: String,
    val accountDeletePath: String,
    /** The word the delete route's `confirm` must be. */
    val deleteConfirm: String,
    val errors: Map<String, RegisterError>,
) {
    fun error(code: String): RegisterError = errors[code] ?: error("No register error $code.")

    companion object {
        val current: RegistrationContract by lazy { parse(Contracts.read("contract/registration.json")) }

        fun parse(json: JsonValue): RegistrationContract {
            val root = json as JsonObject
            val paths = root["paths"] as JsonObject
            val accountPaths = root["accountPaths"] as JsonObject
            val errors = (root["errors"] as JsonObject).fields.mapValues { (code, value) ->
                val error = value as JsonObject
                RegisterError(code, error.number("status").toInt(), error.text("message"))
            }
            return RegistrationContract(
                inviteDays = root.number("inviteDays").toInt(),
                inviteTtlMs = root.number("inviteTtlMs"),
                inviteWrongCodes = root.number("inviteWrongCodes").toInt(),
                inviteFragment = root.text("inviteFragment"),
                checkPath = paths.text("check"),
                startPath = paths.text("start"),
                finishPath = paths.text("finish"),
                nameMaxLength = root.number("nameMaxLength").toInt(),
                accountNamePath = accountPaths.text("name"),
                accountDeletePath = accountPaths.text("delete"),
                deleteConfirm = root.text("deleteConfirm"),
                errors = errors,
            )
        }
    }
}

object Contracts {
    fun read(resource: String): JsonValue {
        val stream = Contracts::class.java.classLoader.getResourceAsStream(resource) ?: error("$resource is missing from the build.")
        return StrictJson.parse(stream.use { it.readBytes().toString(Charsets.UTF_8) })
    }
}

private fun JsonObject.text(name: String): String = (this[name] as JsonString).value

private fun JsonObject.number(name: String): Long = (this[name] as JsonNumber).text.toLong()
