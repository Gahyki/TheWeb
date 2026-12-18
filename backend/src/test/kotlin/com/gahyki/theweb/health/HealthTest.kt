package com.gahyki.theweb.health

import com.gahyki.theweb.support.TestApp
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestInstance

@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class HealthTest {
    private val app = TestApp.start()

    @AfterAll
    fun stop() = app.close()

    @Test
    fun `health answers with no settings at all`() {
        val answer = app.client().get("/api/health")
        assertThat(answer.status).isEqualTo(200)
        assertThat(answer.text).isEqualTo("""{"status":"ok"}""")
        assertThat(answer.header("content-security-policy")).isNotBlank()
        assertThat(answer.header("cache-control")).isEqualTo("no-store")
        assertThat(answer.header("date")).isNotBlank()
        assertThat(answer.header("content-type")).startsWith("application/json")
    }

    @Test
    fun `HEAD gets the headers and no body`() {
        val answer = app.raw().request("HEAD", "/api/health")
        assertThat(answer.status).isEqualTo(200)
        assertThat(answer.body).isEmpty()
        assertThat(answer.header("content-length")).isEqualTo("15")
    }
}
