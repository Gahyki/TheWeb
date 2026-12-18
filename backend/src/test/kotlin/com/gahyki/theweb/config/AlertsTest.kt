package com.gahyki.theweb.config

import com.gahyki.theweb.mail.AlertResult
import com.gahyki.theweb.mail.Alerts
import com.gahyki.theweb.mail.SendResult
import com.gahyki.theweb.support.LogCapture
import com.gahyki.theweb.support.RecordingMailer
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import java.time.Duration
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class AlertsTest {
    @Test
    fun `alerts go to ALERT_TO, else CONTACT_TO, else contact at gahyki`() {
        val mailer = RecordingMailer()
        assertThat(Alerts(mailer, Settings.load(mapOf("ALERT_TO" to " private@example.com ", "CONTACT_TO" to "c@example.com"))).recipient).isEqualTo("private@example.com")
        assertThat(Alerts(mailer, Settings.load(mapOf("CONTACT_TO" to "c@example.com"))).recipient).isEqualTo("c@example.com")
        assertThat(Alerts(mailer, Settings.load(emptyMap())).recipient).isEqualTo("contact@gahyki.com")
        assertThat(Alerts(mailer, Settings.load(emptyMap())).send("Owner sign-in", "text")).isEqualTo(AlertResult.SENT)
        assertThat(mailer.sent.single().to).isEqualTo("contact@gahyki.com")
        assertThat(mailer.sent.single().replyTo).isNull()
    }

    @Test
    fun `a failed send logs and runs onFailed, no mailer means not configured`() {
        LogCapture().use { logs ->
            var failed = 0
            val result = Alerts(RecordingMailer(SendResult.FAILED), Settings.load(emptyMap())).send("s", "t") { failed++ }
            assertThat(result).isEqualTo(AlertResult.FAILED)
            assertThat(failed).isEqualTo(1)
            assertThat(logs.lines).contains("Sign-in alert failed.")
        }
        assertThat(Alerts(RecordingMailer(SendResult.NOT_CONFIGURED), Settings.load(emptyMap())).send("s", "t")).isEqualTo(AlertResult.NOT_CONFIGURED)
    }

    @Test
    fun `the answer waits at most the limit, a late failure still runs onFailed`() {
        LogCapture().use { logs ->
            val mailer = RecordingMailer(SendResult.FAILED, Duration.ofMillis(600))
            val done = CountDownLatch(1)
            val started = System.nanoTime()
            val result = Alerts(mailer, Settings.load(emptyMap()), Duration.ofMillis(100)).send("s", "t") { done.countDown() }
            assertThat(result).isEqualTo(AlertResult.LATE)
            assertThat((System.nanoTime() - started) / 1_000_000).isLessThan(500)
            assertThat(logs.lines).contains("Sign-in alert still sending after 3 s.")
            assertThat(done.await(5, TimeUnit.SECONDS)).isTrue()
        }
    }
}
