package com.gahyki.theweb.site

import com.gahyki.theweb.json.JsonWriter
import com.gahyki.theweb.json.StrictJson
import com.gahyki.theweb.mail.Mail
import com.gahyki.theweb.mail.SendResult
import com.gahyki.theweb.support.LogCapture
import com.gahyki.theweb.support.RecordingMailer
import com.gahyki.theweb.support.TestApp
import com.gahyki.theweb.support.TestClient
import com.gahyki.theweb.support.WithRecordingMailer
import com.gahyki.theweb.validation.Email
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test

/** The TypeScript backend's contact tests, with H5, H6, H7 and H23. */
class ContactTest {
    private val origin = "http://localhost:5173"
    private val message = mapOf("name" to "Test Sender", "email" to "sender@example.com", "message" to "This is a test message with enough characters.")
    private val smtp = mapOf(
        "APP_ORIGIN" to origin,
        "ALLOWED_HOSTS" to "127.0.0.1",
        "SMTP_HOST" to "smtp.example.com",
        "SMTP_PORT" to "587",
        "SMTP_USER" to "test-user",
        "SMTP_PASSWORD" to "test-password",
        "CONTACT_FROM" to "website@example.com",
        "CONTACT_TO" to "owner@example.com",
    )

    private class Api(val app: TestApp) {
        val client: TestClient = app.client().also {
            it.defaults["Origin"] = "http://localhost:5173"
        }
        val sent: List<Mail> get() = app.bean<RecordingMailer>().sent

        fun post(body: Any?, headers: Map<String, String> = emptyMap()) = client.post("/api/contact", body, headers)
    }

    private fun <T> withApi(env: Map<String, String> = smtp, limit: Int = 10, recording: Boolean = true, run: (Api) -> T): T {
        val all = env + ("CONTACT_RATE_LIMIT" to limit.toString())
        val configs = if (recording) arrayOf<Class<*>>(WithRecordingMailer::class.java) else emptyArray()
        return TestApp.start(all, *configs).use { run(Api(it)) }
    }

    private fun mailOf(fields: Map<String, String>, to: String = "owner@example.com") = Mail(
        to = to,
        subject = "New message from your personal website",
        text = "From: ${fields["name"]}\nEmail: ${fields["email"]}\n\n${fields["message"]}",
        replyTo = fields["email"],
    )

    @Test
    fun `validates, restricts origin, sends, and limits requests`() {
        withApi(limit = 3) { api ->
            assertThat(api.post(message, mapOf("Origin" to "https://attacker.example")).status).isEqualTo(403)
            assertThat(api.post("""{"name":"x"}""", mapOf("Content-Type" to "text/plain")).status).isEqualTo(415)
            assertThat(api.post(message + ("message" to "x".repeat(11_000))).status).isEqualTo(413)

            val invalidEmail = api.post(message + ("email" to "not-an-email"))
            assertThat(invalidEmail.status).isEqualTo(400)
            assertThat(invalidEmail.text).isEqualTo("""{"error":"Please enter a valid email address.","field":"email"}""")

            repeat(2) {
                val answer = api.post(message)
                assertThat(answer.status).isEqualTo(202)
                assertThat(answer.text).isEqualTo("""{"status":"accepted"}""")
            }
            assertThat(api.sent).containsExactly(mailOf(message), mailOf(message))

            val limited = api.post(message)
            assertThat(limited.status).isEqualTo(429)
            assertThat(limited.text).isEqualTo("""{"error":"Too many messages. Please try again later."}""")
            assertThat(limited.header("retry-after")).isEqualTo("900")
            assertThat(api.sent).hasSize(2)
        }
    }

    @Test
    fun `counted answers carry draft-8 RateLimit headers, and refusals before the limit carry none`() {
        withApi(limit = 3) { api ->
            for (early in listOf(
                api.post(message, mapOf("Origin" to "https://attacker.example")),
                api.post("x", mapOf("Content-Type" to "text/plain")),
                api.post("{", emptyMap()),
            )) {
                assertThat(early.header("ratelimit")).`as`(early.toString()).isNull()
                assertThat(early.header("ratelimit-policy")).isNull()
            }
            val expected = listOf(2 to 202, 1 to 400, 0 to 202, 0 to 429, 0 to 429)
            for ((remaining, status) in expected) {
                val answer = api.post(if (status == 400) message + ("name" to "\t") else message)
                assertThat(answer.status).isEqualTo(status)
                // Express's req.ip with TRUST_PROXY_HOPS 0 is the socket's address.
                assertThat(answer.header("ratelimit")).isEqualTo(""""3-in-15min"; r=$remaining; t=900""")
                assertThat(answer.header("ratelimit-policy")).isEqualTo(""""3-in-15min"; q=3; w=900; pk=:MTJjYTE3YjQ5YWYy:""")
            }
        }
    }

    @Test
    fun `does not claim delivery when SMTP is unconfigured, or when the send fails`() {
        withApi(env = mapOf("APP_ORIGIN" to origin, "ALLOWED_HOSTS" to "127.0.0.1"), recording = false) { api ->
            val answer = api.post(message)
            assertThat(answer.status).isEqualTo(503)
            assertThat(answer.text).isEqualTo("""{"error":"Contact delivery is not configured yet."}""")
            assertThat(answer.header("ratelimit")).isNotNull()
            // Validation still comes first.
            assertThat(api.post(message + ("email" to "x")).status).isEqualTo(400)
        }
        withApi { api ->
            api.app.bean<RecordingMailer>().result = SendResult.FAILED
            LogCapture().use { logs ->
                val answer = api.post(message)
                assertThat(answer.status).isEqualTo(502)
                assertThat(answer.text).isEqualTo("""{"error":"Message delivery failed. Please try again later."}""")
                assertThat(logs.contains("Contact message delivery failed.")).isTrue()
            }
        }
    }

    @Test
    fun `delivery defaults to the public contact address`() {
        withApi(env = smtp - "CONTACT_TO") { api ->
            assertThat(api.post(message).status).isEqualTo(202)
            assertThat(api.sent.single().to).isEqualTo("contact@gahyki.com")
        }
    }

    @Test
    fun `rejects CR so a message cannot end SMTP DATA early, and keeps LF and TAB`() {
        withApi { api ->
            for (injected in listOf("Hello there friend\r\n.\r\nMAIL FROM:<x@y>\r\n", "Hello there friend\r.\rMAIL FROM:<x@y>")) {
                val answer = api.post(message + ("message" to injected))
                assertThat(answer.status).isEqualTo(400)
                assertThat(answer.text).isEqualTo("""{"error":"Messages can only use English letters, numbers, and basic punctuation.","field":"message"}""")
            }
            assertThat(api.sent).isEmpty()
            val multiLine = message + ("message" to "First line here.\nSecond line.\n\tIndented.")
            assertThat(api.post(multiLine).status).isEqualTo(202)
            assertThat(api.sent).containsExactly(mailOf(multiLine))
        }
    }

    @Test
    fun `the message keeps to its allowed characters after mapping phone punctuation`() {
        val error = """{"error":"Messages can only use English letters, numbers, and basic punctuation.","field":"message"}"""
        withApi { api ->
            for (value in listOf("Great site, merci beaucoup! café", "Love the planets 🪐 a lot", "안녕하세요 반갑습니다")) {
                val answer = api.post(message + ("message" to value))
                assertThat(answer.status).`as`(value).isEqualTo(400)
                assertThat(answer.text).`as`(value).isEqualTo(error)
            }
            assertThat(api.sent).isEmpty()
            assertThat(api.post(message + ("message" to "“It’s great” – really… thanks")).status).isEqualTo(202)
            assertThat(api.sent.single().text).endsWith("\n\n\"It's great\" - really... thanks")
        }
    }

    @Test
    fun `the name keeps to its allowed characters after mapping phone punctuation`() {
        val error = """{"error":"Names can only use letters (accents are fine), numbers, and basic punctuation.","field":"name"}"""
        withApi { api ->
            for (value in listOf("김가희", "Ada 🪐", "Ada\tLovelace", "2×3")) {
                val answer = api.post(message + ("name" to value))
                assertThat(answer.status).`as`(value).isEqualTo(400)
                assertThat(answer.text).`as`(value).isEqualTo(error)
            }
            assertThat(api.sent).isEmpty()
            assertThat(api.post(message + ("name" to "Conan O’Brien")).status).isEqualTo(202)
            assertThat(api.sent.single().text).startsWith("From: Conan O'Brien\n")
            for (value in listOf("José", "François Müller", "Łukasz Żółw")) {
                assertThat(api.post(message + ("name" to value)).status).`as`(value).isEqualTo(202)
            }
            assertThat(api.sent.drop(1).map { it.text.substringAfter("From: ").substringBefore('\n') })
                .containsExactly("José", "François Müller", "Łukasz Żółw")
        }
    }

    @Test
    fun `a name typed with a combining accent is sent as one character`() {
        withApi { api ->
            assertThat(api.post(message + ("name" to "José")).status).isEqualTo(202)
            assertThat(api.sent.single().text).startsWith("From: José\n")
        }
    }

    @Test
    fun `H7 names refuse Latin Extended-B, compatibility characters and format characters`() {
        val error = """{"error":"Names can only use letters (accents are fine), numbers, and basic punctuation.","field":"name"}"""
        withApi { api ->
            // U+0180, U+01C3 and U+01C0 are Latin Extended-B; U+212A KELVIN SIGN folds to K under NFC; U+200B and U+FEFF are format characters; U+2028 separates lines.
            for (value in listOf("\u0180ob", "Ada\u01c3", "\u212aelvin", "Ada\u200bLovelace", "Ada\u2028Lovelace", "Ada\ufeffLovelace", "\u01c0da")) {
                val answer = api.post(message + ("name" to value))
                assertThat(answer.status).`as`(value).isEqualTo(400)
                assertThat(answer.text).`as`(value).isEqualTo(error)
            }
            assertThat(api.sent).isEmpty()
        }
    }

    @Test
    fun `H6 the email must meet the new email rule, so RFC specials can't reach Reply-To`() {
        val error = """{"error":"Please enter a valid email address.","field":"email"}"""
        withApi(limit = 100) { api ->
            for (value in listOf("x,y@a.bc", "<x>@a.bc", "x;y@a.bc", "\"x\"@a.bc", "x(y)@a.bc", ".x@a.bc", "x..y@a.bc", "x@-a.bc", "x@a-.bc", "${"a".repeat(65)}@a.bc", "x@${"a".repeat(64)}.bc")) {
                val answer = api.post(message + ("email" to value))
                assertThat(answer.status).`as`(value).isEqualTo(400)
                assertThat(answer.text).`as`(value).isEqualTo(error)
            }
            assertThat(api.sent).isEmpty()
            val answer = api.post(message + ("email" to "  first.last+tag@sub.example.com  "))
            assertThat(answer.status).isEqualTo(202)
            assertThat(api.sent.single().replyTo).isEqualTo("first.last+tag@sub.example.com")
        }
    }

    @Test
    fun `whitespace at either end of the name and message is dropped as today, and refused inside`() {
        withApi(limit = 100) { api ->
            val padded = mapOf("name" to "\u3000Bob\t", "email" to "bob@example.com", "message" to "\rHello there friend\u000b\u2028\r\n")
            assertThat(api.post(padded).status).isEqualTo(202)
            assertThat(api.sent.single().text).isEqualTo("From: Bob\nEmail: bob@example.com\n\nHello there friend")
            val inside = api.post(padded + ("message" to "Hello\u3000there friend"))
            assertThat(inside.status).isEqualTo(400)
            assertThat(inside.text).isEqualTo("""{"error":"Messages can only use English letters, numbers, and basic punctuation.","field":"message"}""")
            assertThat(api.post(padded + ("name" to "Bo\tb")).text).contains(""""field":"name"""")
            assertThat(api.sent).hasSize(1)
        }
    }

    @Test
    fun `H6 contact's email rule, pinned, refuses these addresses today's rule took, and takes these`() {
        fun field(email: String): Any? = when (val result = ContactForm.parse(StrictJson.parse(JsonWriter.write(message + ("email" to email))))) {
            is ContactForm.Result.Valid -> null
            is ContactForm.Result.Invalid -> result.body["field"]
        }
        val refused = listOf(
            // IDN, numeric, one-letter and hyphenated top-level labels.
            "user@example.xn--zckzah", "user@example.123", "user@example.c", "user@example.co-uk",
            // Local-part characters outside letters, digits and . _ ' + -.
            "first&last@example.com", "user=tag@example.com", "user/dept@example.com", "user%host@example.com", "user!x@example.com",
            "{x}@example.com", "user~x@example.com", "user*x@example.com", "user\$x@example.com", "user?x@example.com", "user^x@example.com",
            "user|x@example.com", "user#x@example.com", "`x@example.com", "x[y]@example.com", "x:y@example.com",
            // A local part ending in ' or a dot.
            "o'@example.com", "x.@example.com",
            // Domain labels with anything but letters, digits and inner hyphens.
            "user@sub_domain.example.com", "user@ex!ample.com", "user@[127.0.0.1]",
        )
        for (email in refused) assertThat(field(email)).`as`(email).isEqualTo("email")
        for (email in listOf("o'neil@example.com", "user@xn--bcher-kva.example", "user@123.example.com", "user.name+tag@mail.example.org", "a_b-c@example.com")) {
            assertThat(field(email)).`as`(email).isNull()
        }
    }

    @Test
    fun `H5 a contact POST with no Origin is refused`() {
        withApi { api ->
            val answer = api.app.client().post("/api/contact", message)
            assertThat(answer.status).isEqualTo(403)
            assertThat(answer.text).isEqualTo("""{"error":"Request origin is not allowed."}""")
            val wrongHost = api.app.raw().request(
                "POST", "/api/contact", listOf("Host: evil.example", "Origin: $origin", "Content-Type: application/json"),
                com.gahyki.theweb.json.JsonWriter.bytes(message),
            )
            assertThat(wrongHost.status).isEqualTo(403)
            // The type is checked first, as the Playwright wiring spec expects.
            val plain = api.app.client().post("/api/contact", "not json", mapOf("Content-Type" to "text/plain"))
            assertThat(plain.status).isEqualTo(415)
            assertThat(plain.text).isEqualTo("""{"error":"Content-Type must be application/json."}""")
            assertThat(api.sent).isEmpty()
        }
    }

    @Test
    fun `field errors follow name, email, message, and only for character rules`() {
        val generic = """{"error":"Please check the contact form fields."}"""
        val name = """{"error":"Names can only use letters (accents are fine), numbers, and basic punctuation.","field":"name"}"""
        val email = """{"error":"Please enter a valid email address.","field":"email"}"""
        val text = """{"error":"Messages can only use English letters, numbers, and basic punctuation.","field":"message"}"""
        val cases = listOf(
            message + ("name" to "") to name,
            message + ("name" to "   ") to name,
            message + ("name" to "a".repeat(101)) to generic,
            message + ("name" to "a".repeat(99) + "🪐") to name,
            message + ("name" to "\t") + ("email" to "x") to name,
            message + ("email" to "x") + ("message" to "\r") to email,
            message + ("email" to "") to email,
            message + ("email" to "a".repeat(64) + "@" + List(4) { "b".repeat(60) }.joinToString(".") + ".com") to generic,
            message + ("message" to "123456789") to generic,
            message + ("message" to " ".repeat(20)) to text,
            message + ("message" to "a".repeat(5001)) to generic,
            message + ("message" to "…".repeat(1700)) to generic,
            message + ("extra" to "x") to generic,
            message + ("extra" to "x") + ("name" to "\t") to name,
            message - "email" to generic,
            message - "email" + ("name" to "\t") to name,
            message + ("name" to 5) to generic,
            emptyMap<String, Any>() to generic,
        )
        withApi(limit = 100) { api ->
            for ((body, expected) in cases) {
                val answer = api.post(body)
                assertThat(answer.status).`as`(body.toString().take(80)).isEqualTo(400)
                assertThat(answer.text).`as`(body.toString().take(80)).isEqualTo(expected)
            }
            for (raw in listOf("[]", "[1]")) assertThat(api.post(raw).text).`as`(raw).isEqualTo(generic)
            assertThat(api.client.send("POST", "/api/contact", ByteArray(0), mapOf("Content-Type" to "application/json")).text).isEqualTo(generic)
            assertThat(api.post(message + ("name" to "a".repeat(100))).status).isEqualTo(202)
            // H2: a duplicate key no longer sends the last one.
            val duplicate = api.post("""{"name":"Ada","name":"Bob","email":"a@b.example","message":"Hello there friend"}""")
            assertThat(duplicate.status).isEqualTo(400)
            assertThat(duplicate.text).isEqualTo("""{"error":"Request body must be valid JSON."}""")
            assertThat(api.sent).hasSize(1)
        }
    }

    @Test
    fun `the email rule accepts real addresses and stays fast on crafted input`() {
        for (valid in listOf("a@b.example", "x@a.bc", "first.last+tag@sub.example.com")) assertThat(Email.isNewEmail(valid)).`as`(valid).isTrue()
        for (invalid in listOf("a@b", "a@.com", "a@b.", "a@b..c", "a b@c.d", "a@@b.c", "josé@example.com", "a@bücher.example", "a b@c.d")) {
            assertThat(Email.isNewEmail(invalid)).`as`(invalid).isFalse()
        }
        for (crafted in listOf("a@${".".repeat(9000)} ", "a@${"a.".repeat(4500)} ", "${"a.".repeat(4500)}@a.bc", "a".repeat(9000))) {
            repeat(5) { Email.isNewEmail(crafted) }
            val ms = (1..5).minOf {
                val start = System.nanoTime()
                assertThat(Email.isNewEmail(crafted)).isFalse()
                (System.nanoTime() - start) / 1_000_000.0
            }
            assertThat(ms).`as`("email rule on crafted input, best of five").isLessThan(10.0)
        }
    }

    @Test
    fun `H23 API paths are exact`() {
        withApi { api ->
            for (path in listOf("/api/health/", "/API/HEALTH", "/api/Age", "/api/contact/")) {
                val answer = api.client.get(path)
                assertThat(answer.status).`as`(path).isEqualTo(404)
                assertThat(answer.text).isEqualTo("""{"error":"Not found."}""")
            }
            assertThat(api.client.get("/api/health").status).isEqualTo(200)
            assertThat(api.client.get("/api/contact").status).isEqualTo(404)
        }
    }
}
