package com.gahyki.theweb.site

import com.gahyki.theweb.config.BirthMonth
import com.gahyki.theweb.config.SettingError
import com.gahyki.theweb.config.Settings
import com.gahyki.theweb.json.JsonNumber
import com.gahyki.theweb.json.JsonObject
import com.gahyki.theweb.support.MutableClock
import com.gahyki.theweb.support.TestApp
import com.gahyki.theweb.support.TestClock
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Test
import java.time.Instant
import java.time.ZoneId

/** The TypeScript backend's age tests. */
class AgeTest {
    @Test
    fun `answers only the server-calculated age, cached privately for an hour`() {
        TestApp.start(mapOf("PROFILE_BIRTH_YEAR" to "2000", "PROFILE_BIRTH_MONTH" to "1", "PROFILE_TIME_ZONE" to "UTC")).use { app ->
            val answer = app.client().get("/api/age")
            assertThat(answer.status).isEqualTo(200)
            assertThat(answer.header("cache-control")).isEqualTo("private, max-age=3600")
            assertThat(answer.header("content-type")).isEqualTo("application/json;charset=utf-8")
            val body = answer.json() as JsonObject
            assertThat(body.fields.keys).containsExactly("age")
            val age = (body["age"] as JsonNumber).text.toInt()
            assertThat(age).isBetween(0, 130).isEqualTo(26)
            val head = app.client().head("/api/age")
            assertThat(head.status).isEqualTo(200)
            assertThat(head.body).isEmpty()
        }
    }

    @Test
    fun `reports missing configuration`() {
        TestApp.start().use { app ->
            val answer = app.client().get("/api/age")
            assertThat(answer.status).isEqualTo(503)
            assertThat(answer.text).isEqualTo("""{"error":"Age display is not configured."}""")
            assertThat(answer.header("cache-control")).isEqualTo("no-store")
        }
    }

    @Test
    fun `the age changes on the first day of the birth month, at midnight in the zone`() {
        val birth = BirthMonth(1999, 8)
        val utc = ZoneId.of("UTC")
        assertThat(ProfileAge.at(birth, utc, Instant.parse("2026-07-31T23:59:59Z"))).isEqualTo(26)
        assertThat(ProfileAge.at(birth, utc, Instant.parse("2026-08-01T00:00:00Z"))).isEqualTo(27)
        val vancouver = ZoneId.of("America/Vancouver")
        assertThat(ProfileAge.at(birth, vancouver, Instant.parse("2026-08-01T06:59:00Z"))).isEqualTo(26)
        assertThat(ProfileAge.at(birth, vancouver, Instant.parse("2026-08-01T07:00:00Z"))).isEqualTo(27)
        TestApp.start(mapOf("PROFILE_BIRTH_YEAR" to "1999", "PROFILE_BIRTH_MONTH" to "8", "PROFILE_TIME_ZONE" to "UTC")).use { app ->
            val clock = app.bean<MutableClock>()
            clock.set(Instant.parse("2026-07-31T23:59:59Z"))
            assertThat(app.client().get("/api/age").text).isEqualTo("""{"age":26}""")
            clock.set(Instant.parse("2026-08-01T00:00:00Z"))
            assertThat(app.client().get("/api/age").text).isEqualTo("""{"age":27}""")
        }
    }

    @Test
    fun `birth year and month must both be valid`() {
        assertThatThrownBy { Settings.load(mapOf("PROFILE_BIRTH_YEAR" to "1999"), TestClock.START_CLOCK) }
            .isInstanceOf(SettingError::class.java).hasMessageContaining("must be set")
        assertThatThrownBy { Settings.load(mapOf("PROFILE_BIRTH_YEAR" to "1999", "PROFILE_BIRTH_MONTH" to "13"), TestClock.START_CLOCK) }
            .isInstanceOf(SettingError::class.java).hasMessageContaining("valid past year and month")
    }
}
