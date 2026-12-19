package com.gahyki.theweb.http

import com.gahyki.theweb.crypto.CookieSigner
import com.gahyki.theweb.json.JsonValue
import com.gahyki.theweb.json.JsonWriter
import com.gahyki.theweb.json.obj
import com.gahyki.theweb.validation.Fields
import com.gahyki.theweb.validation.ObjectSchema
import jakarta.servlet.http.HttpServletRequest
import java.time.Instant

/** How a route's refusals look on the wire. */
enum class ErrorFamily {
    /** Express's answers today: `application/json; charset=utf-8`, `{"error":...}`. */
    API,

    /**
     * Better Auth's answers today: `application/json`, `{"message":...,"code":...}`; an unexpected 500
     * has an empty body. Failures before Better Auth's router (budgets, per-IP limits) were Express's.
     */
    AUTH,
}

/** Which Host and Origin a POST must come with. */
enum class Guard {
    NONE,

    /** BETTER_AUTH_URL's origin, with Better Auth's refusal codes. */
    SIGN_IN,

    /** An origin in APP_ORIGIN, refused as `Request origin is not allowed.`. */
    SITE,

    /** The Host allowlist alone, for server-to-server OAuth calls, refused as 400 `invalid_request`. */
    HOST_ONLY,
}

/** What a route takes as a body. */
sealed interface BodyKind {
    /** No body at all; one is refused. */
    data object None : BodyKind

    /** JSON the handler checks itself (contact, whose errors and counting are its own). Content-Type is always required. */
    data object Json : BodyKind

    /** JSON checked against the schema before the handler; no body counts as `{}`. Auth routes only. */
    class Schema(val schema: ObjectSchema) : BodyKind

    /** `application/x-www-form-urlencoded` read by FormCodec; refusals in the OAuth shape. Content-Type is always required. */
    data object Form : BodyKind
}

/** A refusal made before the handler ran: a guard's (403, or HOST_ONLY's 400) or a schema's 400. */
data class Refusal(
    val status: Int,
    val code: String?,
    /** The parsed body, when there was one. */
    val body: JsonValue?,
    val ip: String?,
    val userAgent: String?,
    val at: Instant,
)

/** One route: an exact method and path. GET routes answer HEAD too. */
class RouteSpec(
    val method: String,
    val path: String,
    val family: ErrorFamily,
    val body: BodyKind,
    val needsSignIn: Boolean,
    val guard: Guard,
    /** Told about guard and schema refusals, for example to log them. */
    val onRefused: (Refusal) -> Unit = {},
    /** Asked on each request; while false the route answers exactly as if it didn't exist. */
    val enabled: () -> Boolean = { true },
    val handler: (Call) -> Reply,
) {
    init {
        require(method == "GET" || method == "POST") { "A route is GET or POST." }
        require(path.startsWith("/api/") || path == "/api") { "Routes are under /api; every other path is the gate's." }
        require(method == "POST" || guard == Guard.NONE) { "Only POST routes have a guard." }
        require(method == "POST" || body == BodyKind.None) { "GET routes take no body." }
        require(body !is BodyKind.Schema || family == ErrorFamily.AUTH) { "Only auth routes have a schema; its refusal is Better Auth's." }
    }

    override fun toString(): String = "$method $path"
}

/** The app host's gate, for every path outside /api. It sees only GET and HEAD with no body. */
fun interface GateRoute {
    fun handle(call: Call): Reply
}

/** A request as a handler sees it, after the pipeline's checks. */
class Call(
    val request: HttpServletRequest,
    val method: String,
    /** The path as sent, never decoded. */
    val path: String,
    /** The parsed JSON body, or null when the route takes none. */
    val json: JsonValue?,
    /** The schema's fields, for routes with a schema. */
    val fields: Fields?,
    /** ClientIp's value, or null when there is none. */
    val ip: String?,
    val userAgent: String?,
    val now: Instant,
    private val signer: CookieSigner?,
    /** The form body's parameters, for form routes. */
    val form: Map<String, String>? = null,
) {
    val isHead: Boolean get() = method == "HEAD"

    val cookies: Map<String, String> by lazy {
        Cookies.parse(request.getHeaders("Cookie")?.toList()?.joinToString("; "))
    }

    fun header(name: String): String? = request.getHeader(name)

    fun cookie(name: String): String? = cookies[name]

    /** The cookie's signed value when its signature checks out with BETTER_AUTH_SECRET; null otherwise or while sign-in is off. */
    fun signedCookie(name: String): String? = signer?.verify(cookies[name])

    fun schemaFields(): Fields = fields ?: error("$path has no schema.")
}

/** An answer. Headers replace the pipeline's, except Set-Cookie, which adds. */
class Reply(
    val status: Int,
    val contentType: String?,
    val body: ByteArray,
    val headers: List<Pair<String, String>> = emptyList(),
) {
    fun withHeader(name: String, value: String): Reply = Reply(status, contentType, body, headers + (name to value))

    fun withCookies(cookies: List<String>): Reply = Reply(status, contentType, body, headers + cookies.map { "Set-Cookie" to it })

    companion object {
        const val API_JSON = "application/json; charset=utf-8"
        const val AUTH_JSON = "application/json"
        const val TEXT = "text/plain; charset=utf-8"

        fun json(status: Int, value: Any?, family: ErrorFamily = ErrorFamily.API): Reply =
            Reply(status, if (family == ErrorFamily.API) API_JSON else AUTH_JSON, JsonWriter.bytes(value))

        /** `{"error":...}` plus a `code` or `field`. */
        fun apiError(status: Int, error: String, extraKey: String? = null, extraValue: String? = null): Reply =
            json(status, if (extraKey == null) obj("error" to error) else obj("error" to error, extraKey to extraValue))

        /** `{"message":...,"code":...}`; `code` is left out where Better Auth leaves it out. */
        fun authError(status: Int, message: String, code: String?): Reply =
            json(status, if (code == null) obj("message" to message) else obj("message" to message, "code" to code), ErrorFamily.AUTH)

        /** RFC 6749's error answer: `{"error":...,"error_description":...}`. */
        fun oauthError(status: Int, error: String, description: String): Reply =
            json(status, obj("error" to error, "error_description" to description))

        fun text(status: Int, text: String): Reply = Reply(status, TEXT, text.toByteArray(Charsets.UTF_8))

        fun empty(status: Int): Reply = Reply(status, null, ByteArray(0))

        val NOT_FOUND_API: Reply get() = apiError(404, "Not found.")
    }
}
