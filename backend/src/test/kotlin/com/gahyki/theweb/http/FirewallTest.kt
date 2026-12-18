package com.gahyki.theweb.http

import com.gahyki.theweb.support.TestApp
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestInstance
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Primary

/** A gate that opens every path, so only the firewall stands between a spelling and it. */
@TestConfiguration(proxyBeanMethods = false)
class OpenGate {
    @Bean
    @Primary
    fun alwaysOpenGate(): GateRoute = GateRoute { Reply.text(200, "gate") }
}

@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class FirewallTest {
    private val app = TestApp.start(emptyMap(), OpenGate::class.java)

    @AfterAll
    fun stop() = app.close()

    @Test
    fun `H22 paths the firewall refuses never reach the gate`() {
        assertThat(app.raw().request("GET", "/sandbox").text).isEqualTo("gate")
        for (path in listOf("/sandbox-assets//index-a1.js", "//sandbox", "/sandbox;x", "/a/%2e%2e/b", "/x%25y", "/a%2Fb", "/./sandbox", "/a/../sandbox")) {
            val answer = app.raw().request("GET", path)
            assertThat(answer.status).`as`(path).isEqualTo(404)
            assertThat(answer.text).`as`(path).isEqualTo("Not found.")
            assertThat(answer.header("x-robots-tag")).`as`(path).isEqualTo("noindex")
        }
    }

    @Test
    fun `characters browsers send unencoded in a path or query reach the gate, as they reached Express`() {
        for (path in listOf("/a[b]", "/a|b", "/a{b}", "/a^b", "/a`b", "/a\"b", "/a<b>", "/sandbox?x={a}|b^c`d[e]\"<>\\f")) {
            assertThat(app.raw().request("GET", path).text).`as`(path).isEqualTo("gate")
        }
    }
}
