package com.gahyki.theweb.json

/** A JSON value with object keys in their order, as read or as written. */
sealed interface JsonValue

data class JsonObject(val fields: LinkedHashMap<String, JsonValue>) : JsonValue {
    operator fun get(key: String): JsonValue? = fields[key]
}

data class JsonArray(val items: List<JsonValue>) : JsonValue

data class JsonString(val value: String) : JsonValue

/** The number as written, so nothing is rounded on the way through. */
data class JsonNumber(val text: String) : JsonValue

data class JsonBool(val value: Boolean) : JsonValue

data object JsonNull : JsonValue

/** The name zod uses for a value's type in its messages. */
fun JsonValue?.typeName(): String = when (this) {
    null -> "undefined"
    is JsonObject -> "object"
    is JsonArray -> "array"
    is JsonString -> "string"
    is JsonNumber -> "number"
    is JsonBool -> "boolean"
    JsonNull -> "null"
}

/** An ordered object for the writer: `obj("a" to 1, "b" to null)`. */
fun obj(vararg pairs: Pair<String, Any?>): Map<String, Any?> = linkedMapOf(*pairs)
