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
 * starts with. Refusals keep today's Express bodies. A form body has the same caps, FormCodec's
 * rules and OAuth's `invalid_request` refusals.
 */
object BodyReader {
    const val MAX_BYTES = 10240

    sealed interface Result {
        data class Ok(val json: JsonValue?, val form: Map<String, String>? = null) : Result

        data class Refused(val reply: Reply) : Result
    }

    private val TOO_LARGE get() = Reply.apiError(413, "Request body is too large.")
    private val NOT_JSON_TYPE get() = Reply.apiError(415, "Content-Type must be application/json.")
    private val UNREADABLE get() = Reply.apiError(415, "The request could not be read.")
    private val BAD_JSON get() = Reply.apiError(400, "Request body must be valid JSON.")
    private val BODY_ON_GET get() = Reply.apiError(400, "The request could not be read.")
    private const val FORM_TYPE = "application/x-www-form-urlencoded"

    private fun formRefusal(status: Int, description: String) = Result.Refused(Reply.oauthError(status, "invalid_request", description))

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
            BodyKind.Form -> return readForm(request)
        }
        mediaTypeRefusal(request.getHeader("Content-Type"))?.let { return Result.Refused(it) }
        if (!identityEncoding(request)) return Result.Refused(UNREADABLE)
        if (request.contentLengthLong > MAX_BYTES) return Result.Refused(TOO_LARGE)
        val bytes = readCapped(request) ?: return Result.Refused(Reply.apiError(400, "The request could not be read."))
        if (bytes.size > MAX_BYTES) return Result.Refused(TOO_LARGE)
        if (bytes.isEmpty()) return Result.Ok(JsonObject(LinkedHashMap()))
        val text = JsUri.strictUtf8(bytes) ?: return Result.Refused(BAD_JSON)
        return try {
            Result.Ok(StrictJson.parse(text))
        } catch (_: JsonRefused) {
            Result.Refused(BAD_JSON)
        }
    }

    private fun readForm(request: HttpServletRequest): Result {
        when (mediaType(request.getHeader("Content-Type"), FORM_TYPE)) {
            MediaType.OK -> {}
            MediaType.OTHER_TYPE -> return formRefusal(415, "Content-Type must be $FORM_TYPE.")
            MediaType.OTHER_CHARSET -> return formRefusal(415, "The request could not be read.")
        }
        if (!identityEncoding(request)) return formRefusal(415, "The request could not be read.")
        if (request.contentLengthLong > MAX_BYTES) return formRefusal(413, "Request body is too large.")
        val bytes = readCapped(request) ?: return formRefusal(400, "The request could not be read.")
        if (bytes.size > MAX_BYTES) return formRefusal(413, "Request body is too large.")
        val text = JsUri.strictUtf8(bytes) ?: return formRefusal(400, FormCodec.MALFORMED)
        return when (val form = FormCodec.decode(text)) {
            is FormCodec.Result.Ok -> Result.Ok(null, form.fields)
            is FormCodec.Result.Refused -> formRefusal(400, form.description)
        }
    }

    private fun identityEncoding(request: HttpServletRequest): Boolean {
        val encoding = request.getHeader("Content-Encoding")
        return encoding == null || encoding.trim().equals("identity", ignoreCase = true)
    }

    /** Up to one byte past the cap, so a longer body shows; null when it can't be read. */
    private fun readCapped(request: HttpServletRequest): ByteArray? = try {
        request.inputStream.readNBytes(MAX_BYTES + 1)
    } catch (_: IOException) {
        null
    }

    /** Null when the Content-Type is JSON in UTF-8. */
    fun mediaTypeRefusal(header: String?): Reply? = when (mediaType(header, "application/json")) {
        MediaType.OK -> null
        MediaType.OTHER_TYPE -> NOT_JSON_TYPE
        MediaType.OTHER_CHARSET -> UNREADABLE
    }

    private enum class MediaType { OK, OTHER_TYPE, OTHER_CHARSET }

    /** `expected`, any case, with no parameter but `charset=utf-8`. */
    private fun mediaType(header: String?, expected: String): MediaType {
        if (header == null) return MediaType.OTHER_TYPE
        val parts = header.split(';')
        if (!parts[0].trim().equals(expected, ignoreCase = true)) return MediaType.OTHER_TYPE
        for (parameter in parts.drop(1)) {
            val eq = parameter.indexOf('=')
            if (eq < 0) return MediaType.OTHER_TYPE
            val name = parameter.substring(0, eq).trim().lowercase(Locale.ROOT)
            val value = parameter.substring(eq + 1).trim().removeSurrounding("\"").lowercase(Locale.ROOT)
            if (name != "charset") return MediaType.OTHER_TYPE
            if (value != "utf-8") return MediaType.OTHER_CHARSET
        }
        return MediaType.OK
    }
}
