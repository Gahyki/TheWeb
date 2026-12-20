package com.gahyki.theweb.validation

/**
 * A first or last name in a schema body: the contact form's name rule, after a loose cap that only
 * bounds what reaches it. The reasons name the rule, never the value.
 */
object PersonName {
    const val CAP = 1024

    const val EMPTY_REASON = "Too small: expected string to have >=1 characters"
    const val FORMAT_REASON = "Invalid string: must hold only Latin letters, numbers and basic punctuation"
    val LENGTH_REASON = "Too big: expected string to have <=${ContactText.NAME_MAX} characters"

    /** Null when the name is good, else why it isn't. */
    fun reason(raw: String): String? = when (ContactText.name(raw)) {
        is ContactText.Result.Ok -> null
        ContactText.Result.Length -> LENGTH_REASON
        ContactText.Result.Format -> if (raw.jsTrim().isEmpty()) EMPTY_REASON else FORMAT_REASON
    }

    /** The stored form of a name the schema took: trimmed, NFC, punctuation mapped. */
    fun normalized(raw: String): String = (ContactText.name(raw) as? ContactText.Result.Ok)?.value ?: error("The schema let a bad name through.")
}

/** A required first or last name field; over the cap, the cap's issue is the only one. */
fun ObjectSchema.Builder.personName(field: String) =
    string(field, maxLength = PersonName.CAP) { if (it.length > PersonName.CAP) null else PersonName.reason(it) }
