package com.gahyki.theweb.site

import com.gahyki.theweb.config.Logs
import com.gahyki.theweb.config.MailAddress
import com.gahyki.theweb.config.Settings
import com.gahyki.theweb.config.Smtp
import com.gahyki.theweb.mail.Mail
import com.gahyki.theweb.mail.Mailer
import com.gahyki.theweb.mail.SendResult
import jakarta.mail.Message
import jakarta.mail.Session
import jakarta.mail.internet.InternetAddress
import jakarta.mail.internet.MimeMessage
import java.time.Duration
import java.util.Date
import java.util.Properties
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import javax.net.ssl.SSLSocketFactory

/**
 * SMTP when the SMTP settings are complete, otherwise not configured. Implicit TLS on port 465 or
 * with SMTP_SECURE=true, else STARTTLS, which the server must offer; the server's name is checked
 * against its certificate either way. One connection per mail, 10 s per socket step and 15 s for
 * the whole send. Nothing secret is logged.
 */
class SiteMailer(
    private val settings: Settings,
    /** Only tests set this, to trust a throwaway certificate; otherwise the JDK's trust store decides. */
    private val tls: SSLSocketFactory? = null,
    private val socketTimeout: Duration = Duration.ofSeconds(10),
    private val deadline: Duration = Duration.ofSeconds(15),
) : Mailer {
    override val configured: Boolean get() = settings.smtp != null

    override fun send(mail: Mail): SendResult {
        val smtp = settings.smtp ?: return SendResult.NOT_CONFIGURED
        val result = CompletableFuture<SendResult>()
        val worker = Thread.ofVirtual().name("smtp").start {
            result.complete(
                try {
                    deliver(smtp, mail)
                    SendResult.SENT
                } catch (error: Throwable) {
                    // An Error too, so the caller hears now rather than at the deadline.
                    Logs.failure("SMTP send failed.", error)
                    SendResult.FAILED
                },
            )
        }
        return try {
            result.get(deadline.toMillis(), TimeUnit.MILLISECONDS)
        } catch (_: TimeoutException) {
            // A virtual thread's socket closes when it is interrupted.
            worker.interrupt()
            Logs.error("SMTP send failed. It took longer than ${deadline.toSeconds()} s.")
            SendResult.FAILED
        }
    }

    /** One strictly parsed address; a name in it is written as a UTF-8 encoded word, as the parser keeps it raw. */
    private fun address(text: String): InternetAddress {
        val parsed = MailAddress.parse(text)
        return parsed.personal?.let { InternetAddress(parsed.address, it, "UTF-8") } ?: parsed
    }

    private fun deliver(smtp: Smtp, mail: Mail) {
        val from = address(smtp.from)
        val session = Session.getInstance(properties(smtp, from))
        val message = MimeMessage(session)
        message.setFrom(from)
        message.setRecipient(Message.RecipientType.TO, address(mail.to))
        if (mail.replyTo != null) message.replyTo = arrayOf(MailAddress.parse(mail.replyTo))
        message.setSubject(mail.subject, "UTF-8")
        message.setText(mail.text, "UTF-8")
        message.sentDate = Date()
        message.saveChanges()
        session.getTransport("smtp").use { transport ->
            transport.connect(smtp.host, smtp.port, smtp.user, smtp.password)
            transport.sendMessage(message, message.allRecipients)
        }
    }

    private fun properties(smtp: Smtp, from: InternetAddress): Properties {
        val millis = socketTimeout.toMillis().toString()
        val domain = from.address.substringAfterLast('@', "").ifEmpty { "localhost" }
        return Properties().apply {
            put("mail.smtp.auth", "true")
            put("mail.smtp.connectiontimeout", millis)
            put("mail.smtp.timeout", millis)
            put("mail.smtp.writetimeout", millis)
            put("mail.smtp.ssl.enable", smtp.secure.toString())
            put("mail.smtp.starttls.enable", (!smtp.secure).toString())
            put("mail.smtp.starttls.required", (!smtp.secure).toString())
            put("mail.smtp.ssl.checkserveridentity", "true")
            if (tls != null) put("mail.smtp.ssl.socketFactory", tls)
            // The envelope sender, the EHLO name and the Message-ID's domain, so no host name lookup runs.
            put("mail.smtp.from", from.address)
            put("mail.smtp.localhost", domain)
            put("mail.from", from.address)
        }
    }
}
