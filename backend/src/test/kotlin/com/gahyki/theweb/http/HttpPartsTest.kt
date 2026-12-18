package com.gahyki.theweb.http

import com.gahyki.theweb.config.Settings
import com.gahyki.theweb.limits.PerIpLimiter
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.mock.web.MockHttpServletRequest

class HttpPartsTest {
    @Test
    fun `cookies parse with better-call's quirks`() {
        val name = "better-auth.session_token"
        assertThat(Cookies.parse("$name=v; $name=")[name]).isEqualTo("v")
        assertThat(Cookies.parse("$name=\"vQ")[name]).isEqualTo("v")
        assertThat(Cookies.parse("theme=dark; $name=v")[name]).isEqualTo("v")
        assertThat(Cookies.parse("theme=dark;$name=v")[name]).isEqualTo("v")
        assertThat(Cookies.parse("$name =v")[name]).isEqualTo("v")
        assertThat(Cookies.parse("junk; $name=a%2Fb")[name]).isEqualTo("a/b")
        assertThat(Cookies.parse("$name=a%E9")[name]).isEqualTo("a%E9")
        assertThat(Cookies.parse("better-auth-session_token=v")).doesNotContainKey(name)
        assertThat(Cookies.parse("theme=__Secure-$name")).doesNotContainKey(name)
        assertThat(Cookies.parse(null)).isEmpty()
    }

    @Test
    fun `Set-Cookie lines are Better Auth's`() {
        val secure = AuthCookies("__Secure-", true)
        assertThat(secure.set(secure.sessionToken, "v", AuthCookies.SESSION_MAX_AGE))
            .isEqualTo("__Secure-better-auth.session_token=v; Max-Age=86400; Path=/; HttpOnly; Secure; SameSite=Lax")
        assertThat(secure.expire(secure.sessionData)).isEqualTo("__Secure-better-auth.session_data=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax")
        val plain = AuthCookies("", false)
        assertThat(plain.set(plain.twoFactor, "v", AuthCookies.TWO_FACTOR_MAX_AGE)).isEqualTo("better-auth.two_factor=v; Max-Age=600; Path=/; HttpOnly; SameSite=Lax")
    }

    private fun request(remote: String, vararg forwarded: String) = MockHttpServletRequest().apply {
        remoteAddr = remote
        for (value in forwarded) addHeader("X-Forwarded-For", value)
    }

    @Test
    fun `H20 X-Forwarded-For counts only with TRUST_PROXY_HOPS of 1 or more`() {
        assertThat(ClientIp(0).of(request("10.0.0.1", "198.51.100.7"))).isEqualTo("10.0.0.1")
        assertThat(ClientIp(1).of(request("10.0.0.1", "198.51.100.7"))).isEqualTo("198.51.100.7")
        assertThat(ClientIp(1).of(request("10.0.0.1", "203.0.113.9, 198.51.100.7"))).isEqualTo("198.51.100.7")
        assertThat(ClientIp(2).of(request("10.0.0.1", "203.0.113.9, 198.51.100.7"))).isEqualTo("203.0.113.9")
        assertThat(ClientIp(1).of(request("10.0.0.1", "203.0.113.9", "198.51.100.7"))).isEqualTo("198.51.100.7")
        for (junk in listOf("x".repeat(100), "1.2.3.4:80", "01.2.3.4", "[::1]", "fe80::1%eth0", "", "256.1.1.1")) {
            assertThat(ClientIp(1).of(request("10.0.0.1", junk))).`as`(junk).isNull()
        }
        assertThat(ClientIp(1).of(request("10.0.0.1"))).isNull()
        assertThat(ClientIp(2).of(request("10.0.0.1", "198.51.100.7"))).isNull()
    }

    @Test
    fun `addresses are canonical, and limit keys use Better Auth's IPv6 slash 64`() {
        assertThat(ClientIp.canonical("2001:DB8::1")).isEqualTo("2001:0db8:0000:0000:0000:0000:0000:0001")
        assertThat(ClientIp.canonical("::ffff:192.0.2.1")).isEqualTo("192.0.2.1")
        assertThat(ClientIp.canonical("::ffff:c000:201")).isEqualTo("192.0.2.1")
        assertThat(ClientIp.canonical("0:0:0:0:0:0:0:1")).isEqualTo("0000:0000:0000:0000:0000:0000:0000:0001")
        assertThat(ClientIp.subnet("2001:0db8:0000:0000:1234:0000:0000:0001")).isEqualTo("2001:0db8:0000:0000:0000:0000:0000:0000")
        assertThat(PerIpLimiter.key("203.0.113.1", "/register/check")).isEqualTo("203.0.113.1|/register/check")
        assertThat(PerIpLimiter.key(null, "/sign-in/email")).isEqualTo("no-trusted-ip|/sign-in/email")
        assertThat(PerIpLimiter.key("2001:0db8:0000:0000:1234:0000:0000:0001", "/x")).isEqualTo("2001:0db8:0000:0000:0000:0000:0000:0000|/x")
    }

    @Test
    fun `Host headers parse strictly`() {
        assertThat(OriginGuard.parseHost("App.Gahyki.com")).isEqualTo("app.gahyki.com" to null)
        assertThat(OriginGuard.parseHost("127.0.0.1:3001")).isEqualTo("127.0.0.1" to 3001)
        assertThat(OriginGuard.parseHost("[::1]:8080")).isEqualTo("[::1]" to 8080)
        for (bad in listOf("", "a b", "x:", "x:y", "x:99999", "[::1", "a_b", "a/b")) {
            assertThat(OriginGuard.parseHost(bad)).`as`(bad).isNull()
        }
        assertThat(Settings.load(mapOf("ALLOWED_HOSTS" to "[::1]")).hostAllowed("[::1]", 80)).isTrue()
    }
}
