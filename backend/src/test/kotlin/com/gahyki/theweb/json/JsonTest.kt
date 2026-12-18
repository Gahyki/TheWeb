package com.gahyki.theweb.json

import com.gahyki.theweb.text.JsUri
import com.gahyki.theweb.text.UriError
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Test
import java.time.Instant

class JsonTest {
    @Test
    fun `reads objects and arrays and keeps key order`() {
        val value = StrictJson.parse("""{"b":1,"a":[true,null,"x"],"c":{"d":-1.5e3}}""") as JsonObject
        assertThat(value.fields.keys).containsExactly("b", "a", "c")
        assertThat(value["a"]).isEqualTo(JsonArray(listOf(JsonBool(true), JsonNull, JsonString("x"))))
        assertThat(StrictJson.parse("[]")).isEqualTo(JsonArray(emptyList()))
    }

    @Test
    fun `H2 refuses duplicates, trailing data, bare values, comments and deep nesting`() {
        for (bad in listOf(
            """{"name":"a","name":"b"}""",
            """{} {}""",
            """{}x""",
            """"hi"""",
            "null",
            "1",
            "",
            "   ",
            """{"a":1,}""",
            """{'a':1}""",
            """{"a":NaN}""",
            """{"a":01}""",
            "{/* c */}",
            "[[[[[[[[[]]]]]]]]]",
        )) {
            assertThatThrownBy { StrictJson.parse(bad) }.`as`(bad).isInstanceOf(JsonRefused::class.java)
        }
        assertThat(StrictJson.parse("[[[[[[[[]]]]]]]]")).isInstanceOf(JsonArray::class.java)
    }

    @Test
    fun `H3 caps strings at 10240 characters and numbers at 32`() {
        assertThat(StrictJson.parse("""{"a":"${"x".repeat(10240)}"}""")).isInstanceOf(JsonObject::class.java)
        assertThatThrownBy { StrictJson.parse("""{"a":"${"x".repeat(10241)}"}""") }.isInstanceOf(JsonRefused::class.java)
        assertThat(StrictJson.parse("""{"a":${"1".repeat(32)}}""")).isInstanceOf(JsonObject::class.java)
        assertThatThrownBy { StrictJson.parse("""{"a":${"1".repeat(33)}}""") }.isInstanceOf(JsonRefused::class.java)
    }

    @Test
    fun `writes the way JSON stringify does`() {
        assertThat(JsonWriter.write(obj("a" to "\"\\/\b\u000c\n\r\t\u0001\u001f\u007f\u2028", "b" to null, "c" to listOf(1, true))))
            .isEqualTo("{\"a\":\"\\\"\\\\/\\b\\f\\n\\r\\t\\u0001\\u001f\u007f\u2028\",\"b\":null,\"c\":[1,true]}")
        assertThat(JsonWriter.write("\ud800x\udc00")).isEqualTo("\"\\ud800x\\udc00\"")
        assertThat(JsonWriter.write("🪐")).isEqualTo("\"🪐\"")
        assertThat(JsonWriter.write(listOf("abcde-12345", "FGHIJ-67890"))).isEqualTo("""["abcde-12345","FGHIJ-67890"]""")
    }

    @Test
    fun `numbers come out as Number toString writes them`() {
        val cases = mapOf(
            0.0 to "0", -0.0 to "0", 1.0 to "1", 1.5 to "1.5", -2.25 to "-2.25", 0.1 to "0.1", 1e21 to "1e+21", 1e20 to "100000000000000000000",
            123456789012.0 to "123456789012", 1e-7 to "1e-7", 0.000001 to "0.000001", 1.5e-10 to "1.5e-10", 12345.678 to "12345.678",
        )
        for ((value, text) in cases) assertThat(JsonWriter.number(value)).`as`(value.toString()).isEqualTo(text)
        assertThat(JsonWriter.number(Double.NaN)).isEqualTo("null")
    }

    @Test
    fun `dates come out as Date toJSON writes them`() {
        assertThat(JsDate.format(Instant.parse("2026-12-17T10:00:00Z"))).isEqualTo("2026-12-17T10:00:00.000Z")
        assertThat(JsonWriter.write(Instant.parse("2026-12-17T10:00:00.123456Z"))).isEqualTo("\"2026-12-17T10:00:00.123Z\"")
    }

    @Test
    fun `URI components are encoded as JavaScript encodes them`() {
        assertThat(JsUri.encodeComponent("owner+x'y@example.com ~!*()\u00e9")).isEqualTo("owner%2Bx'y%40example.com%20~!*()%C3%A9")
        assertThat(JsUri.decodeComponent("a%2Fb%C3%A9")).isEqualTo("a/b\u00e9")
        assertThatThrownBy { JsUri.decodeComponent("%E9") }.isInstanceOf(UriError::class.java)
        assertThatThrownBy { JsUri.decodeComponent("%Z1") }.isInstanceOf(UriError::class.java)
        assertThatThrownBy { JsUri.encodeComponent("\ud800") }.isInstanceOf(UriError::class.java)
    }
}
