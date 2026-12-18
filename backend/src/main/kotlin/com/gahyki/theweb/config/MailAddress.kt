package com.gahyki.theweb.config

import jakarta.mail.internet.AddressException
import jakarta.mail.internet.InternetAddress

/** One mailbox, parsed as the mailer sends to it: Angus Mail's strict parse, and no list or group. */
object MailAddress {
    fun parse(value: String): InternetAddress {
        val address = InternetAddress(value, true)
        if (address.isGroup) throw AddressException("A group address", value)
        return address
    }

    fun isSingle(value: String): Boolean = try {
        parse(value)
        true
    } catch (_: AddressException) {
        false
    }
}
