package com.gahyki.theweb.validation

import com.gahyki.theweb.json.JsonBool
import com.gahyki.theweb.json.JsonObject
import com.gahyki.theweb.json.JsonString
import com.gahyki.theweb.json.JsonValue
import com.gahyki.theweb.json.typeName

/** One problem with a body, written the way better-call writes zod's issues. */
data class Issue(val field: String?, val reason: String) {
    override fun toString(): String = if (field == null) "[body] $reason" else "[body.$field] $reason"
}

/** What a body field must be. Every field is a string or a boolean; a body is an object. */
class FieldRule internal constructor(
    val name: String,
    val required: Boolean,
    val type: Type,
    val maxLength: Int?,
    val pattern: Regex?,
    val check: ((String) -> String?)?,
) {
    enum class Type(val zodName: String) { STRING("string"), BOOLEAN("boolean") }
}

class Fields internal constructor(private val values: Map<String, JsonValue>) {
    fun string(name: String): String = (values[name] as JsonString).value

    fun stringOrNull(name: String): String? = (values[name] as? JsonString)?.value

    fun booleanOrNull(name: String): Boolean? = (values[name] as? JsonBool)?.value

    fun has(name: String): Boolean = name in values
}

/**
 * An object schema: the listed fields with their type, cap and rule, and nothing else. Unknown
 * keys are refused without naming them, so a message never echoes what the client sent.
 */
class ObjectSchema private constructor(val fields: List<FieldRule>) {
    sealed interface Result {
        data class Valid(val fields: Fields) : Result

        data class Invalid(val issues: List<Issue>) : Result {
            val message: String get() = issues.joinToString("; ")
        }
    }

    fun validate(body: JsonValue?): Result {
        if (body !is JsonObject) {
            return Result.Invalid(listOf(Issue(null, "Invalid input: expected object, received ${body.typeName()}")))
        }
        val issues = ArrayList<Issue>()
        for (rule in fields) {
            val value = body[rule.name]
            if (value == null) {
                if (rule.required) issues.add(Issue(rule.name, "Invalid input: expected ${rule.type.zodName}, received undefined"))
                continue
            }
            issues.addAll(check(rule, value))
        }
        val known = fields.map { it.name }.toSet()
        if (body.fields.keys.any { it !in known }) issues.add(Issue(null, "Unrecognized key"))
        return if (issues.isEmpty()) Result.Valid(Fields(body.fields)) else Result.Invalid(issues)
    }

    private fun check(rule: FieldRule, value: JsonValue): List<Issue> {
        val expected = rule.type.zodName
        if (value.typeName() != expected) {
            return listOf(Issue(rule.name, "Invalid input: expected $expected, received ${value.typeName()}"))
        }
        if (value !is JsonString) return emptyList()
        val text = value.value
        val issues = ArrayList<Issue>()
        val max = rule.maxLength
        if (max != null && text.length > max) {
            issues.add(Issue(rule.name, "Too big: expected string to have <=$max characters"))
        }
        val pattern = rule.pattern
        if (pattern != null && !pattern.matches(text)) {
            issues.add(Issue(rule.name, "Invalid string: must match pattern ${Patterns.shown(pattern)}"))
        }
        rule.check?.invoke(text)?.let { issues.add(Issue(rule.name, it)) }
        return issues
    }

    class Builder {
        private val fields = ArrayList<FieldRule>()

        /** A string, with an optional cap in UTF-16 units, an exact pattern and a rule that returns a reason or null. */
        fun string(
            name: String,
            maxLength: Int? = null,
            pattern: Regex? = null,
            required: Boolean = true,
            check: ((String) -> String?)? = null,
        ) {
            fields.add(FieldRule(name, required, FieldRule.Type.STRING, maxLength, pattern, check))
        }

        fun boolean(name: String, required: Boolean = false) {
            fields.add(FieldRule(name, required, FieldRule.Type.BOOLEAN, null, null, null))
        }

        fun build(): ObjectSchema {
            require(fields.map { it.name }.toSet().size == fields.size) { "A field is listed twice." }
            return ObjectSchema(fields.toList())
        }
    }

    companion object {
        fun of(block: Builder.() -> Unit): ObjectSchema = Builder().apply(block).build()

        /** `{}` and nothing in it, for routes whose body carries nothing. */
        val EMPTY: ObjectSchema = of {}
    }
}

