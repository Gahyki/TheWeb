package com.gahyki.theweb.mail

import com.gahyki.theweb.config.Logs
import com.gahyki.theweb.config.Settings
import java.time.Duration
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/** One mail; it is always from CONTACT_FROM. */
data class Mail(val to: String, val subject: String, val text: String, val replyTo: String? = null)

enum class SendResult { SENT, FAILED, NOT_CONFIGURED }

interface Mailer {
    val configured: Boolean

    fun send(mail: Mail): SendResult
}

enum class AlertResult { SENT, FAILED, LATE, NOT_CONFIGURED }

/**
 * The owner's sign-in alerts: to ALERT_TO, else CONTACT_TO, else contact@gahyki.com. The answer
 * waits 3 s at most; a send still going after that finishes on its own.
 */
class Alerts(private val mailer: Mailer, settings: Settings, private val wait: Duration = Duration.ofSeconds(3)) {
    val recipient: String = settings.alertTo

    /** `onFailed` runs whenever the send fails, also after the wait has given up, e.g. to give a slot back. */
    fun send(subject: String, text: String, onFailed: () -> Unit = {}): AlertResult {
        if (!mailer.configured) return AlertResult.NOT_CONFIGURED
        val sending = CompletableFuture<SendResult>()
        Thread.ofVirtual().name("alert").start {
            val result = try {
                mailer.send(Mail(recipient, subject, text))
            } catch (error: Exception) {
                Logs.failure("Sign-in alert failed.", error)
                runCatching(onFailed)
                sending.complete(SendResult.FAILED)
                return@start
            }
            if (result == SendResult.FAILED) {
                Logs.error("Sign-in alert failed.")
                runCatching(onFailed)
            }
            sending.complete(result)
        }
        return try {
            when (sending.get(wait.toMillis(), TimeUnit.MILLISECONDS)) {
                SendResult.SENT -> AlertResult.SENT
                SendResult.FAILED -> AlertResult.FAILED
                SendResult.NOT_CONFIGURED -> AlertResult.NOT_CONFIGURED
            }
        } catch (_: TimeoutException) {
            Logs.error("Sign-in alert still sending after 3 s.")
            AlertResult.LATE
        }
    }
}
