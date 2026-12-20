package com.gahyki.theweb.http

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test

class FormCodecTest {
    private fun fields(text: String) = (FormCodec.decode(text) as FormCodec.Result.Ok).fields

    private fun refusal(text: String) = (FormCodec.decode(text) as FormCodec.Result.Refused).description

    @Test
    fun `decodes plus and percent escapes as UTF-8, keeps the order, and skips empty parts`() {
        assertThat(fields("grant_type=authorization_code&code=a%2Bb+c&redirect_uri=https%3A%2F%2Fapp.example%2Fcb"))
            .containsExactly(
                java.util.Map.entry("grant_type", "authorization_code"),
                java.util.Map.entry("code", "a+b c"),
                java.util.Map.entry("redirect_uri", "https://app.example/cb"),
            )
        assertThat(fields("a=%C3%A9%e2%82%ac&&b&c=")).isEqualTo(mapOf("a" to "\u00e9\u20ac", "b" to "", "c" to ""))
        assertThat(fields("x=a=b")).isEqualTo(mapOf("x" to "a=b"))
        assertThat(fields("")).isEmpty()
        // Characters a browser leaves unencoded in a query are visible ASCII and pass as they are.
        assertThat(fields("state=a:b/c?d@e[f]")).isEqualTo(mapOf("state" to "a:b/c?d@e[f]"))
    }

    @Test
    fun `one component decodes alone, as Basic credentials need`() {
        assertThat(FormCodec.decodeComponent("archive")).isEqualTo("archive")
        assertThat(FormCodec.decodeComponent("a%2Db+c")).isEqualTo("a-b c")
        assertThat(FormCodec.decodeComponent("a%2")).isNull()
        assertThat(FormCodec.decodeComponent("a:b")).isEqualTo("a:b")
    }

    @Test
    fun `refuses a repeated parameter, even spelled another way`() {
        for (text in listOf("code=a&code=b", "code=a&%63ode=b", "a&a", "=x&=y")) {
            assertThat(refusal(text)).`as`(text).isEqualTo(FormCodec.REPEATED)
        }
    }

    @Test
    fun `refuses bad escapes, bytes that aren't UTF-8, and raw characters outside visible ASCII`() {
        for (text in listOf("a=%", "a=%4", "a=%zz", "a=%4g", "a=%C3", "a=%C3%28", "a=%ED%A0%80", "a=%FF", "a=b c", "a=\u00e9", "a=\t", "a=\u0000", "a=%\u0661\u0662")) {
            assertThat(refusal(text)).`as`(text).isEqualTo(FormCodec.MALFORMED)
        }
    }

    @Test
    fun `a query is read the same way, up to 4096 characters, and none is no parameters`() {
        assertThat((FormCodec.decodeQuery(null) as FormCodec.Result.Ok).fields).isEmpty()
        val longest = "state=" + "x".repeat(FormCodec.MAX_QUERY - 6)
        assertThat((FormCodec.decodeQuery(longest) as FormCodec.Result.Ok).fields["state"]).hasSize(4090)
        assertThat(FormCodec.decodeQuery(longest + "x")).isEqualTo(FormCodec.Result.Refused(FormCodec.QUERY_TOO_LONG))
        assertThat(FormCodec.decodeQuery("a=1&a=2")).isEqualTo(FormCodec.Result.Refused(FormCodec.REPEATED))
        assertThat(FormCodec.decodeQuery("a=%G0")).isEqualTo(FormCodec.Result.Refused(FormCodec.MALFORMED))
    }

    @Test
    fun `encodes everything but RFC 3986's unreserved characters, the same however a value was sent`() {
        assertThat(FormCodec.encode("AZaz09-._~")).isEqualTo("AZaz09-._~")
        assertThat(FormCodec.encode("a b+c/d:e?f&g=h%i#\u00e9")).isEqualTo("a%20b%2Bc%2Fd%3Ae%3Ff%26g%3Dh%25i%23%C3%A9")
        val pairs = listOf("response_type" to "code", "redirect_uri" to "https://app.example/cb?x=1", "state" to "s t")
        val encoded = FormCodec.encode(pairs)
        assertThat(encoded).isEqualTo("response_type=code&redirect_uri=https%3A%2F%2Fapp.example%2Fcb%3Fx%3D1&state=s%20t")
        assertThat(encoded).matches("[A-Za-z0-9._~%&=-]+")
        assertThat(fields(encoded)).isEqualTo(pairs.toMap())
        assertThat(FormCodec.encode(fields("state=s+t&redirect_uri=https://app.example/cb%3Fx=1").toList()))
            .isEqualTo("state=s%20t&redirect_uri=https%3A%2F%2Fapp.example%2Fcb%3Fx%3D1")
    }
}
