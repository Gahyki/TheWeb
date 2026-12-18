package com.gahyki.theweb.http

import com.gahyki.theweb.text.JsUri
import com.gahyki.theweb.json.JsonObject
import com.gahyki.theweb.json.JsonRefused
import com.gahyki.theweb.json.JsonValue
import com.gahyki.theweb.json.StrictJson
import jakarta.servlet.http.HttpServletRequest
import java.io.IOException
import java.util.Locale

/**
 * Reads a JSON body strictly: `application/json` with at most `charset=utf-8`, no
 * Content-Encoding but identity, at most 10240 bytes, strict UTF-8 without a BOM, and then
 * StrictJson, which also refuses a BOM: decoded text keeps it as U+FEFF, which no JSON value
 * starts with. Refusals keep today's Express bodies.
 */
object BodyReader {
    const val MAX_BYTES = 10240

    sealed interface Result {
        data class Ok(val json: JsonValue?) : Result

        data class Refused(val reply: Reply) : Result
    }

    private val TOO_LARGE get() = Reply.apiError(413, "Request body is too large.")
    private val NOT_JSON_TYPE get() = Reply.apiError(415, "Content-Type must be application/json.")
    private val UNREADABLE get() = Reply.apiError(415, "The request could not be read.")
    private val BAD_JSON get() = Reply.apiError(400, "Request body must be valid JSON.")
    private val BODY_ON_GET get() = Reply.apiError(400, "The request could not be read.")

    /** Whether the request carries body bytes. */
    fun hasBytes(request: HttpServletRequest): Boolean =
        request.getHeader("Transfer-Encoding") != null || request.contentLengthLong > 0

    /** Whether the request says it has a body at all, even an empty one, as type-is reads it. */
    private fun declaresBody(request: HttpServletRequest): Boolean =
        request.getHeader("Transfer-Encoding") != null || request.getHeader("Content-Length") != null

    fun read(request: HttpServletRequest, kind: BodyKind): Result {
        when (kind) {
            BodyKind.None -> return if (hasBytes(request)) Result.Refused(BODY_ON_GET) else Result.Ok(null)
            BodyKind.Json -> if (!declaresBody(request)) return Result.Refused(NOT_JSON_TYPE)
            is BodyKind.Schema -> if (!declaresBody(request)) return Result.Ok(JsonObject(LinkedHashMap()))
        }
        mediaTypeRefusal(request.getHeader("Content-Type"))?.let { return Result.Refused(it) }
        val encoding = request.getHeader("Content-Encoding")
        if (encoding != null && !encoding.trim().equals("identity", ignoreCase = true)) return Result.Refused(UNREADABLE)
        if (request.contentLengthLong > MAX_BYTES) return Result.Refused(TOO_LARGE)
        val bytes = try {
            request.inputStream.readNBytes(MAX_BYTES + 1)
        } catch (_: IOException) {
            return Result.Refused(Reply.apiError(400, "The request could not be read."))
        }
        if (bytes.size > MAX_BYTES) return Result.Refused(TOO_LARGE)
        if (bytes.isEmpty()) return Result.Ok(JsonObject(LinkedHashMap()))
        val text = JsUri.strictUtf8(bytes) ?: return Result.Refused(BAD_JSON)
        return try {
            Result.Ok(StrictJson.parse(text))
        } catch (_: JsonRefused) {
            Result.Refused(BAD_JSON)
        }
    }

    /** Null when the Content-Type is JSON in UTF-8. */
    fun mediaTypeRefusal(header: String?): Reply? {
        if (header == null) return NOT_JSON_TYPE
        val parts = header.split(';')
        if (!parts[0].trim().equals("application/json", ignoreCase = true)) return NOT_JSON_TYPE
        for (parameter in parts.drop(1)) {
            val eq = parameter.indexOf('=')
            if (eq < 0) return NOT_JSON_TYPE
            val name = parameter.substring(0, eq).trim().lowercase(Locale.ROOT)
            val value = parameter.substring(eq + 1).trim().removeSurrounding("\"").lowercase(Locale.ROOT)
            if (name != "charset") return NOT_JSON_TYPE
            if (value != "utf-8") return UNREADABLE
        }
        return null
    }
}
