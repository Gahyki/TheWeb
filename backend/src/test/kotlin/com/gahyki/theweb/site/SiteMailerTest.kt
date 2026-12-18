package com.gahyki.theweb.site

import com.gahyki.theweb.config.Settings
import com.gahyki.theweb.mail.Alerts
import com.gahyki.theweb.mail.AlertResult
import com.gahyki.theweb.mail.Mail
import com.gahyki.theweb.mail.Mailer
import com.gahyki.theweb.mail.SendResult
import com.gahyki.theweb.support.LogCapture
import com.gahyki.theweb.support.TestApp
import com.gahyki.theweb.support.TestClock
import jakarta.mail.Message
import jakarta.mail.Session
import jakarta.mail.internet.InternetAddress
import jakarta.mail.internet.MimeMessage
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Primary
import java.time.Duration
import java.util.Properties

const val SMTP_PASSWORD = "stub-password-not-real"

fun smtpEnv(port: Int, extra: Map<String, String> = emptyMap()): Map<String, String> = mapOf(
    "SMTP_HOST" to "127.0.0.1",
    "SMTP_PORT" to port.toString(),
    "SMTP_USER" to "stub-user",
    "SMTP_PASSWORD" to SMTP_PASSWORD,
    "CONTACT_FROM" to "website@example.com",
    "CONTACT_TO" to "owner@example.com",
) + extra

/** The real mailer, trusting the stub's throwaway certificate, with short timeouts when a test asks for them. */
object StubMailer {
    @Volatile
    var timeouts: Pair<Duration, Duration> = Duration.ofSeconds(10) to Duration.ofSeconds(15)
}

@TestConfiguration(proxyBeanMethods = false)
class WithStubTrustingMailer {
    @Bean
    @Primary
    fun stubTrustingMailer(settings: Settings): Mailer = SiteMailer(settings, TestTls.loopback.client, StubMailer.timeouts.first, StubMailer.timeouts.second)
}

/** SiteMailer against a 127.0.0.1 SMTP stub: H25 and the mail on the wire. */
class SiteMailerTest {
    private fun settings(port: Int, extra: Map<String, String> = emptyMap()) = Settings.load(smtpEnv(port, extra), TestClock.START_CLOCK)

    private val mail = Mail("owner@example.com", "New message from your personal website", "From: Ada\nEmail: ada@example.com\n\nHello\n.\nMAIL FROM:<x@y>\n..two", "ada@example.com")

    @Test
    fun `sends over STARTTLS with the server's name checked, one parsed Reply-To, CRLF and dot-stuffing`() {
        SmtpStub(SmtpStub.Mode.STARTTLS).use { stub ->
            val mailer = SiteMailer(settings(stub.port), TestTls.loopback.client)
            assertThat(mailer.configured).isTrue()
            assertThat(mailer.send(mail)).isEqualTo(SendResult.SENT)
            assertThat(stub.commands.map { it.substringBefore(' ') }).containsSubsequence("EHLO", "STARTTLS", "EHLO", "AUTH", "MAIL", "RCPT", "DATA", "QUIT")
            assertThat(stub.commands.first()).isEqualTo("EHLO example.com")
            assertThat(stub.logins).containsExactly("stub-user" to SMTP_PASSWORD)
            val received = stub.received.single()
            assertThat(received.from).isEqualTo("website@example.com")
            assertThat(received.to).containsExactly("owner@example.com")
            val (head, body) = received.data.split("\r\n\r\n", limit = 2)
            val headers = head.split("\r\n").associate { it.substringBefore(": ") to it.substringAfter(": ") }
            assertThat(headers["From"]).isEqualTo("website@example.com")
            assertThat(headers["To"]).isEqualTo("owner@example.com")
            assertThat(headers["Reply-To"]).isEqualTo("ada@example.com")
            assertThat(headers["Subject"]).isEqualTo("New message from your personal website")
            assertThat(headers["MIME-Version"]).isEqualTo("1.0")
            assertThat(headers["Content-Type"]).isEqualTo("text/plain; charset=UTF-8")
            assertThat(headers["Content-Transfer-Encoding"]).isEqualTo("7bit")
            assertThat(headers["Message-ID"]).endsWith("@example.com>")
            assertThat(body).isEqualTo("From: Ada\r\nEmail: ada@example.com\r\n\r\nHello\r\n..\r\nMAIL FROM:<x@y>\r\n...two\r\n")
            assertThat(Regex("(^|\r\n)\\.\r\n").containsMatchIn(received.data)).isFalse()
        }
    }

    @Test
    fun `a Latin name goes out in an encoding that fits UTF-8`() {
        SmtpStub(SmtpStub.Mode.STARTTLS).use { stub ->
            val mailer = SiteMailer(settings(stub.port), TestTls.loopback.client)
            assertThat(mailer.send(mail.copy(text = "From: Łukasz Żółw\nEmail: l@example.com\n\nHello there."))).isEqualTo(SendResult.SENT)
            val data = stub.received.single().data
            assertThat(data).contains("Content-Type: text/plain; charset=UTF-8")
            assertThat(data).contains("Content-Transfer-Encoding: quoted-printable")
            assertThat(data).doesNotContain("Content-Transfer-Encoding: 7bit")
            assertThat(data.toByteArray(Charsets.ISO_8859_1).all { it >= 0 }).isTrue()
        }
    }

    @Test
    fun `a non-ASCII name in CONTACT_FROM or CONTACT_TO goes out as an encoded word, so the header stays ASCII`() {
        SmtpStub(SmtpStub.Mode.STARTTLS).use { stub ->
            val mailer = SiteMailer(settings(stub.port, mapOf("CONTACT_FROM" to "Gahyki Wébsite <website@example.com>")), TestTls.loopback.client)
            assertThat(mailer.send(mail.copy(to = "Jösé Owner <owner@example.com>"))).isEqualTo(SendResult.SENT)
            val received = stub.received.single()
            assertThat(received.from).isEqualTo("website@example.com")
            assertThat(received.to).containsExactly("owner@example.com")
            val head = received.data.substringBefore("\r\n\r\n")
            assertThat(head.all { it.code in 0x20..0x7e || it == '\r' || it == '\n' || it == '\t' }).`as`(head).isTrue()
            val message = MimeMessage(Session.getInstance(Properties()), received.data.byteInputStream(Charsets.UTF_8))
            assertThat((message.from.single() as InternetAddress).personal).isEqualTo("Gahyki Wébsite")
            assertThat((message.getRecipients(Message.RecipientType.TO).single() as InternetAddress).personal).isEqualTo("Jösé Owner")
        }
    }

    @Test
    fun `uses implicit TLS on SMTP_SECURE=true`() {
        SmtpStub(SmtpStub.Mode.IMPLICIT_TLS).use { stub ->
            val mailer = SiteMailer(settings(stub.port, mapOf("SMTP_SECURE" to "true")), TestTls.loopback.client)
            assertThat(mailer.send(mail)).isEqualTo(SendResult.SENT)
            assertThat(stub.commands).noneMatch { it == "STARTTLS" }
            assertThat(stub.received).hasSize(1)
        }
    }

    @Test
    fun `H25 a server that doesn't offer STARTTLS gets nothing, not even the password`() {
        SmtpStub(SmtpStub.Mode.PLAIN).use { stub ->
            LogCapture().use { logs ->
                val mailer = SiteMailer(settings(stub.port), TestTls.loopback.client)
                assertThat(mailer.send(mail)).isEqualTo(SendResult.FAILED)
                assertThat(stub.logins).isEmpty()
                assertThat(stub.received).isEmpty()
                assertThat(logs.contains("SMTP send failed.")).isTrue()
                assertThat(logs.lines).noneMatch { SMTP_PASSWORD in it }
            }
        }
    }

    @Test
    fun `H25 a certificate for another name is refused`() {
        SmtpStub(SmtpStub.Mode.STARTTLS, TestTls.otherName).use { stub ->
            LogCapture().use { logs ->
                // The client trusts the certificate; only the name is wrong.
                val mailer = SiteMailer(settings(stub.port), TestTls.otherName.client)
                assertThat(mailer.send(mail)).isEqualTo(SendResult.FAILED)
                assertThat(stub.logins).isEmpty()
                assertThat(stub.received).isEmpty()
                assertThat(logs.lines).noneMatch { SMTP_PASSWORD in it }
            }
        }
    }

    @Test
    fun `H25 a server that never answers fails at the socket timeout, and one that trickles fails at the deadline`() {
        SmtpStub(SmtpStub.Mode.SILENT).use { stub ->
            val mailer = SiteMailer(settings(stub.port), TestTls.loopback.client, socketTimeout = Duration.ofSeconds(1), deadline = Duration.ofSeconds(5))
            val start = System.nanoTime()
            assertThat(mailer.send(mail)).isEqualTo(SendResult.FAILED)
            assertThat(Duration.ofNanos(System.nanoTime() - start)).isLessThan(Duration.ofSeconds(4))
        }
        SmtpStub(SmtpStub.Mode.TRICKLE).use { stub ->
            LogCapture().use { logs ->
                val mailer = SiteMailer(settings(stub.port), TestTls.loopback.client, socketTimeout = Duration.ofSeconds(1), deadline = Duration.ofSeconds(2))
                val start = System.nanoTime()
                assertThat(mailer.send(mail)).isEqualTo(SendResult.FAILED)
                val took = Duration.ofNanos(System.nanoTime() - start)
                assertThat(took).isGreaterThanOrEqualTo(Duration.ofSeconds(2)).isLessThan(Duration.ofSeconds(4))
                assertThat(logs.contains("SMTP send failed. It took longer than 2 s.")).isTrue()
            }
        }
    }

    @Test
    fun `an Error while sending fails the send at once, logged, rather than at the deadline`() {
        val broken = object : javax.net.ssl.SSLSocketFactory() {
            override fun getDefaultCipherSuites(): Array<String> = throw AssertionError("TLS broke")

            override fun getSupportedCipherSuites(): Array<String> = throw AssertionError("TLS broke")

            override fun createSocket(): java.net.Socket = throw AssertionError("TLS broke")

            override fun createSocket(s: java.net.Socket?, host: String?, port: Int, autoClose: Boolean): java.net.Socket = throw AssertionError("TLS broke")

            override fun createSocket(host: String?, port: Int): java.net.Socket = throw AssertionError("TLS broke")

            override fun createSocket(host: String?, port: Int, local: java.net.InetAddress?, localPort: Int): java.net.Socket = throw AssertionError("TLS broke")

            override fun createSocket(host: java.net.InetAddress?, port: Int): java.net.Socket = throw AssertionError("TLS broke")

            override fun createSocket(host: java.net.InetAddress?, port: Int, local: java.net.InetAddress?, localPort: Int): java.net.Socket = throw AssertionError("TLS broke")
        }
        SmtpStub(SmtpStub.Mode.STARTTLS).use { stub ->
            LogCapture().use { logs ->
                val mailer = SiteMailer(settings(stub.port), broken, socketTimeout = Duration.ofSeconds(5), deadline = Duration.ofSeconds(10))
                val start = System.nanoTime()
                assertThat(mailer.send(mail)).isEqualTo(SendResult.FAILED)
                assertThat(Duration.ofNanos(System.nanoTime() - start)).isLessThan(Duration.ofSeconds(5))
                assertThat(logs.lines).anyMatch { it.startsWith("SMTP send failed. TLS broke") }
                assertThat(stub.received).isEmpty()
            }
        }
    }

    @Test
    fun `H25 Reply-To and the recipient are single parsed addresses`() {
        SmtpStub(SmtpStub.Mode.STARTTLS).use { stub ->
            val mailer = SiteMailer(settings(stub.port), TestTls.loopback.client)
            for (bad in listOf(mail.copy(replyTo = "x@a.bc, y@a.bc"), mail.copy(replyTo = "<x>@a.bc"), mail.copy(to = "a@b.example, c@d.example"))) {
                assertThat(mailer.send(bad)).`as`(bad.toString()).isEqualTo(SendResult.FAILED)
            }
            assertThat(stub.received).isEmpty()
        }
    }

    @Test
    fun `without the SMTP settings it isn't configured and sends nothing`() {
        val mailer = SiteMailer(Settings.load(emptyMap(), TestClock.START_CLOCK))
        assertThat(mailer.configured).isFalse()
        assertThat(mailer.send(mail)).isEqualTo(SendResult.NOT_CONFIGURED)
        val partial = SiteMailer(Settings.load(smtpEnv(2525) - "SMTP_PASSWORD", TestClock.START_CLOCK))
        assertThat(partial.configured).isFalse()
    }

    @Test
    fun `both senders mail from the site, contact to CONTACT_TO and alerts to a trimmed ALERT_TO`() {
        StubMailer.timeouts = Duration.ofSeconds(10) to Duration.ofSeconds(15)
        SmtpStub(SmtpStub.Mode.STARTTLS).use { stub ->
            for ((extra, alertTo) in listOf(emptyMap<String, String>() to "owner@example.com", mapOf("ALERT_TO" to " private@example.com ") to "private@example.com")) {
                stub.received.clear()
                val env = smtpEnv(stub.port, extra + mapOf("APP_ORIGIN" to "http://localhost:5173", "ALLOWED_HOSTS" to "127.0.0.1"))
                TestApp.start(env, WithStubTrustingMailer::class.java).use { app ->
                    val answer = app.client().post(
                        "/api/contact",
                        mapOf("name" to "Test Sender", "email" to "sender@example.com", "message" to "Hello\n.\nMAIL FROM:<x@y>"),
                        mapOf("Origin" to "http://localhost:5173"),
                    )
                    assertThat(answer.status).isEqualTo(202)
                    assertThat(app.bean<Alerts>().send("Owner sign-in", "One\n.\nTwo")).isEqualTo(AlertResult.SENT)
                }
                val (contact, alert) = stub.received
                assertThat(contact.from).isEqualTo("website@example.com")
                assertThat(contact.to).containsExactly("owner@example.com")
                assertThat(contact.data).contains("\r\nReply-To: sender@example.com\r\n")
                assertThat(contact.data).endsWith("\r\n\r\nFrom: Test Sender\r\nEmail: sender@example.com\r\n\r\nHello\r\n..\r\nMAIL FROM:<x@y>\r\n")
                assertThat(alert.from).isEqualTo("website@example.com")
                assertThat(alert.to).containsExactly(alertTo)
                assertThat(alert.data).contains("\r\nSubject: Owner sign-in\r\n")
                assertThat(alert.data).doesNotContain("Reply-To")
                assertThat(alert.data).endsWith("\r\n\r\nOne\r\n..\r\nTwo\r\n")
            }
        }
    }

    @Test
    fun `H25 through the contact route, a server without STARTTLS and a stalled one are 502 within the deadline`() {
        for (mode in listOf(SmtpStub.Mode.PLAIN, SmtpStub.Mode.TRICKLE)) {
            StubMailer.timeouts = Duration.ofSeconds(1) to Duration.ofSeconds(2)
            SmtpStub(mode).use { stub ->
                TestApp.start(smtpEnv(stub.port, mapOf("APP_ORIGIN" to "http://localhost:5173", "ALLOWED_HOSTS" to "127.0.0.1")), WithStubTrustingMailer::class.java).use { app ->
                    LogCapture().use { logs ->
                        val start = System.nanoTime()
                        val answer = app.client().post(
                            "/api/contact",
                            mapOf("name" to "Test Sender", "email" to "sender@example.com", "message" to "This is a test message."),
                            mapOf("Origin" to "http://localhost:5173"),
                        )
                        assertThat(answer.status).`as`("$mode").isEqualTo(502)
                        assertThat(answer.text).isEqualTo("""{"error":"Message delivery failed. Please try again later."}""")
                        assertThat(Duration.ofNanos(System.nanoTime() - start)).`as`("$mode").isLessThan(Duration.ofSeconds(4))
                        assertThat(logs.contains("Contact message delivery failed.")).isTrue()
                        assertThat(logs.lines).noneMatch { SMTP_PASSWORD in it }
                    }
                }
            }
        }
        StubMailer.timeouts = Duration.ofSeconds(10) to Duration.ofSeconds(15)
    }
}
