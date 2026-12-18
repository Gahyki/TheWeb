package com.gahyki.theweb.site

import com.gahyki.theweb.support.MutableClock
import com.gahyki.theweb.support.TestApp
import com.gahyki.theweb.support.WithRecordingMailer
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import java.time.Duration
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

/** express-rate-limit 8.7.5's MemoryStore and draft-8 headers, as the contact route uses them. */
class ContactLimiterTest {
    @Test
    fun `names the policy as express-rate-limit does`() {
        val names = mapOf(
            900_000L to "5-in-15min", 90_000L to "5-in-1.5min", 30_000L to "5-in-30sec", 1_500L to "5-in-1.5sec",
            3_600_000L to "5-in-1hr", 7_200_000L to "5-in-2hrs", 5_400_000L to "5-in-1.5hrs", 86_400_000L to "5-in-1day",
            172_800_000L to "5-in-2days", 60_000L to "5-in-1min",
        )
        for ((window, name) in names) assertThat(ContactLimiter.policyName(5, window)).`as`("$window").isEqualTo(name)
    }

    @Test
    fun `keys IPv4 as is, IPv4-mapped IPv6 as IPv4, and other IPv6 by its 56-bit network`() {
        assertThat(ContactLimiter.keyOf("203.0.113.7")).isEqualTo("203.0.113.7")
        assertThat(ContactLimiter.keyOf("2001:0db8:0001:02ff:0000:0000:0000:0001")).isEqualTo("2001:db8:1:200::/56")
        assertThat(ContactLimiter.keyOf("2001:0db8:0000:0000:0001:0000:0000:0001")).isEqualTo("2001:db8::/56")
        assertThat(ContactLimiter.keyOf("0000:0000:0000:0000:0000:0000:0000:0001")).isEqualTo("::/56")
        assertThat(ContactLimiter.keyOf("2001:0db8:0001:0002:0000:0000:0000:0000")).isEqualTo("2001:db8:1::/56")
        assertThat(ContactLimiter.keyOf(null)).isEqualTo(ContactLimiter.NO_IP)
        assertThat(ContactLimiter.compressed(intArrayOf(1, 0, 0, 2, 0, 0, 3, 4))).isEqualTo("1::2:0:0:3:4")
        assertThat(ContactLimiter.compressed(intArrayOf(1, 0, 2, 3, 4, 5, 6, 7))).isEqualTo("1:0:2:3:4:5:6:7")
        assertThat(ContactLimiter.partitionKey("127.0.0.1")).isEqualTo("MTJjYTE3YjQ5YWYy")
    }

    @Test
    fun `a fixed window from the first hit, counting refused requests too`() {
        val clock = MutableClock()
        val limiter = ContactLimiter(2, 60_000, clock)
        assertThat(limiter.hit("203.0.113.7").hits).isEqualTo(1)
        clock.advance(Duration.ofSeconds(30))
        val second = limiter.hit("203.0.113.7")
        assertThat(second.blocked).isFalse()
        assertThat(second.resetSeconds).isEqualTo(30)
        val third = limiter.hit("203.0.113.7")
        assertThat(third.blocked).isTrue()
        assertThat(limiter.hit("203.0.113.7").hits).isEqualTo(4)
        assertThat(limiter.hit("198.51.100.1").blocked).isFalse()
        clock.advance(Duration.ofMillis(29_999))
        assertThat(limiter.hit("203.0.113.7").let { it.blocked to it.resetSeconds }).isEqualTo(true to 1L)
        clock.advance(Duration.ofMillis(1))
        val fresh = limiter.hit("203.0.113.7")
        assertThat(fresh.hits).isEqualTo(1)
        assertThat(fresh.resetSeconds).isEqualTo(60)
    }

    @Test
    fun `the sweep drops only clients whose window is over`() {
        val clock = MutableClock()
        val limiter = ContactLimiter(5, 1_000, clock)
        limiter.hit("203.0.113.1")
        clock.advance(Duration.ofMillis(600))
        repeat(3) { limiter.hit("203.0.113.2") }
        clock.advance(Duration.ofMillis(401))
        // This hit runs the sweep: the first client's window is over, the second's isn't.
        assertThat(limiter.hit("198.51.100.1").hits).isEqualTo(1)
        assertThat(limiter.clientCount).isEqualTo(2)
        assertThat(limiter.hit("203.0.113.2").hits).isEqualTo(4)
    }

    @Test
    fun `parallel hits while the sweep runs never pass the limit`() {
        val pool = Executors.newFixedThreadPool(32)
        try {
            repeat(400) { round ->
                val clock = MutableClock()
                val limiter = ContactLimiter(5, 1_000, clock)
                limiter.hit("1.2.3.4")
                // The window is over, so the burst's first hit sweeps while the others count.
                clock.advance(Duration.ofMillis(1_001))
                val start = CountDownLatch(1)
                val passed = AtomicInteger()
                val done = (1..32).map {
                    pool.submit {
                        start.await()
                        if (!limiter.hit("1.2.3.4").blocked) passed.incrementAndGet()
                    }
                }
                start.countDown()
                done.forEach { it.get() }
                assertThat(passed.get()).`as`("round $round").isEqualTo(5)
            }
        } finally {
            pool.shutdownNow()
        }
    }

    @Test
    fun `H20 with TRUST_PROXY_HOPS 0 a forwarded address is ignored, and with 1 each address has its own count`() {
        val message = mapOf("name" to "Ada", "email" to "ada@example.com", "message" to "Hello there friend.")
        val base = mapOf("APP_ORIGIN" to "http://localhost:5173", "ALLOWED_HOSTS" to "127.0.0.1", "CONTACT_RATE_LIMIT" to "1")
        for ((hops, separate) in listOf("0" to false, "1" to true)) {
            TestApp.start(base + ("TRUST_PROXY_HOPS" to hops), WithRecordingMailer::class.java).use { app ->
                fun post(ip: String) = app.client().post(
                    "/api/contact", message, mapOf("Origin" to "http://localhost:5173", "X-Forwarded-For" to ip),
                ).status
                assertThat(post("203.0.113.1")).isEqualTo(202)
                assertThat(post("203.0.113.2")).`as`("hops $hops").isEqualTo(if (separate) 202 else 429)
                // The rightmost entry is the one the proxy added.
                assertThat(post("198.51.100.9, 203.0.113.1")).`as`("hops $hops").isEqualTo(429)
            }
        }
    }
}
