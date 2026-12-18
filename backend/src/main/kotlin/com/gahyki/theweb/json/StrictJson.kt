package com.gahyki.theweb.json

import tools.jackson.core.JacksonException
import tools.jackson.core.JsonParser
import tools.jackson.core.JsonToken
import tools.jackson.core.ObjectReadContext
import tools.jackson.core.StreamReadConstraints
import tools.jackson.core.StreamReadFeature
import tools.jackson.core.json.JsonFactory

class JsonRefused(message: String) : RuntimeException(message)

/**
 * JSON as JSON.parse reads it, minus what it forgives: duplicate keys, more than 8 levels,
 * strings over 10240 characters, numbers over 32 characters, and anything after the value.
 */
object StrictJson {
    const val MAX_DEPTH = 8
    const val MAX_STRING = 10240
    const val MAX_NUMBER = 32

    private val factory: JsonFactory = JsonFactory.builder()
        .enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION)
        .streamReadConstraints(
            StreamReadConstraints.builder()
                .maxNestingDepth(MAX_DEPTH)
                .maxStringLength(MAX_STRING)
                .maxNameLength(MAX_STRING)
                .maxNumberLength(MAX_NUMBER)
                .maxDocumentLength(64L * 1024)
                .build(),
        )
        .build()

    /** The value in `text`; an object or array at the top, never a bare string or number. */
    fun parse(text: String): JsonValue {
        try {
            factory.createParser(ObjectReadContext.empty(), text).use { parser ->
                val first = parser.nextToken() ?: throw JsonRefused("empty")
                if (first != JsonToken.START_OBJECT && first != JsonToken.START_ARRAY) {
                    throw JsonRefused("not an object or array")
                }
                val value = read(parser, first)
                if (parser.nextToken() != null) throw JsonRefused("trailing data")
                return value
            }
        } catch (error: JacksonException) {
            throw JsonRefused(error.originalMessage ?: "bad JSON")
        }
    }

    /** The value that starts at `token`, from a parser of any factory, so its limits are the factory's. */
    internal fun read(parser: JsonParser, token: JsonToken): JsonValue = when (token) {
        JsonToken.START_OBJECT -> {
            val fields = LinkedHashMap<String, JsonValue>()
            while (true) {
                val next = parser.nextToken()
                if (next == JsonToken.END_OBJECT) break
                if (next != JsonToken.PROPERTY_NAME) throw JsonRefused("bad object")
                val name = parser.currentName()
                val valueToken = parser.nextToken() ?: throw JsonRefused("truncated")
                fields[name] = read(parser, valueToken)
            }
            JsonObject(fields)
        }
        JsonToken.START_ARRAY -> {
            val items = ArrayList<JsonValue>()
            while (true) {
                val next = parser.nextToken() ?: throw JsonRefused("truncated")
                if (next == JsonToken.END_ARRAY) break
                items.add(read(parser, next))
            }
            JsonArray(items)
        }
        JsonToken.VALUE_STRING -> JsonString(parser.string)
        JsonToken.VALUE_NUMBER_INT, JsonToken.VALUE_NUMBER_FLOAT -> JsonNumber(parser.string)
        JsonToken.VALUE_TRUE -> JsonBool(true)
        JsonToken.VALUE_FALSE -> JsonBool(false)
        JsonToken.VALUE_NULL -> JsonNull
        else -> throw JsonRefused("unexpected token")
    }
}
