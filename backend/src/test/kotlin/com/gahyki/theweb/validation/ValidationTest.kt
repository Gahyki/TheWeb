package com.gahyki.theweb.validation

import com.gahyki.theweb.json.JsonWriter
import com.gahyki.theweb.json.StrictJson
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test

class ValidationTest {
    private val accountAccepted = listOf(
        "owner@example.com", "a.b@c.example", "o'brien+tag@mail.example.org", "x_y-z@sub-domain.example.org", "1@2.example",
        "x@a.bc", "a@${"b".repeat(70)}.com", "a@b-.com", "a@b.example",
    )
    private val accountRefused = listOf(
        "jos\u00e9@example.com", "friend@example.c", "a!b@example.com", "not an email", "a..b@example.com", ".a@example.com",
        "a@example.com\n", " a@example.com", "a@-b.com", "a@b.c1", "a@b", "@b.com", "x,y@a.bc", "<x>@a.bc",
    )

    @Test
    fun `the account email rule is zod's`() {
        for (email in accountAccepted) assertThat(Email.isAccountEmail(email)).`as`(email).isTrue()
        for (email in accountRefused) assertThat(Email.isAccountEmail(email)).`as`(email).isFalse()
    }

    @Test
    fun `the hand-written account rule agrees with zod's pattern`() {
        // zod 4.6.7's z.email() pattern.
        val zod = Regex("(?:[A-Za-z0-9_'+\\-]+\\.)*[A-Za-z0-9_'+\\-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9\\-]*\\.)+[A-Za-z]{2,}")
        val alphabet = "aZ09_'+-.@!e\u00e9 "
        val random = java.util.Random(7)
        repeat(300_000) {
            val text = String(CharArray(1 + random.nextInt(11)) { alphabet[random.nextInt(alphabet.length)] })
            assertThat(Email.isAccountEmail(text)).`as`(text).isEqualTo(zod.matches(text))
        }
        for (email in accountAccepted + accountRefused) assertThat(Email.isAccountEmail(email)).`as`(email).isEqualTo(zod.matches(email))
    }

    @Test
    fun `H6 the new email rule adds caps and label rules to zod's`() {
        for (email in listOf("owner@example.com", "o'brien+tag@mail.example.org", "a@b-c.example", "x@a.bc")) {
            assertThat(Email.isNewEmail(email)).`as`(email).isTrue()
        }
        val refused = listOf(
            "x,y@a.bc", "<x>@a.bc", "a@b-.com", "a@${"b".repeat(64)}.com", "${"a".repeat(65)}@example.com",
            "a@example.c0m", "a@example.${"c".repeat(64)}", "${"a".repeat(64)}@${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.${"e".repeat(60)}.com",
        )
        for (email in refused) assertThat(Email.isNewEmail(email)).`as`(email).isFalse()
        // An account zod lets in, with a 70-character label, keeps signing in under the account rule.
        assertThat(Email.isAccountEmail("a@${"b".repeat(70)}.com")).isTrue()
        assertThat(Email.isNewEmail("a@${"b".repeat(70)}.com")).isFalse()
        assertThat(Email.isAccountEmail("a@b-.com")).isTrue()
    }

    @Test
    fun `H6 both email rules stay linear on crafted input`() {
        val crafted = listOf(
            "a".repeat(9000), "a.".repeat(4500), "a@" + "a.".repeat(4500), "a@" + "a".repeat(9000), "a@" + "a-".repeat(4500),
            "a".repeat(4500) + "@" + "a".repeat(4500) + "!", "'+".repeat(4500) + "@", "a@b." + "a".repeat(9000) + "1",
        )
        for (rule in listOf(Email::isAccountEmail, Email::isNewEmail)) {
            for (text in crafted) rule(text)
            for (text in crafted) {
                // The best of five runs, so a pause on a busy machine isn't counted.
                val ms = (1..5).minOf {
                    val start = System.nanoTime()
                    rule(text)
                    (System.nanoTime() - start) / 1_000_000.0
                }
                assertThat(ms).`as`("${text.take(12)}\u2026 ${text.length}").isLessThan(10.0)
            }
        }
    }

    @Test
    fun `H9 a new password refuses unpaired surrogates, controls and U+FFFD`() {
        assertThat(Passwords.isAcceptableNew("correct horse battery staple \u00fc 🪐")).isTrue()
        for (bad in listOf("a\ud800bcdefghijkl", "a\udc00bcdefghijkl", "abcdefghijkl\u0000", "abc\tdefghijkl", "abcdefghijkl\u007f", "abc\u0085defghijkl", "abcdefghijkl\ufffd")) {
            assertThat(Passwords.isAcceptableNew(bad)).`as`(bad).isFalse()
        }
    }

    @Test
    fun `H10 the backup-code compare visits every code`() {
        val codes = List(10) { "code$it-xxxxx" }
        var compared = 0
        val spy = { a: String, b: String -> compared++; ConstantTime.equals(a, b) }
        assertThat(ConstantTime.contains(codes, codes[0], spy)).isTrue()
        assertThat(compared).isEqualTo(10)
        compared = 0
        assertThat(ConstantTime.contains(codes, "nope", spy)).isFalse()
        assertThat(compared).isEqualTo(10)
    }

    @Test
    fun `patterns match the whole input with ASCII digits only`() {
        assertThat(Patterns.TOTP_CODE.matches("012345")).isTrue()
        for (bad in listOf("12345", "1234567", " 123456", "123456\n", "\u0661\u0662\u0663\u0664\u0665\u0666", "12345\uff16")) {
            assertThat(Patterns.TOTP_CODE.matches(bad)).`as`(bad).isFalse()
        }
        assertThat(Patterns.BACKUP_CODE.matches("abcde-12345")).isTrue()
        assertThat(Patterns.BACKUP_CODE.matches("not-a-backup-code")).isFalse()
        assertThat(Patterns.INVITE_TOKEN.matches("A".repeat(32))).isTrue()
        assertThat(Patterns.INVITE_TOKEN.matches("A".repeat(31) + "-")).isFalse()
    }

    @Test
    fun `schemas refuse unknown keys without naming them and say what zod says`() {
        val schema = ObjectSchema.of {
            string("token", pattern = Patterns.INVITE_TOKEN)
            string("code", pattern = Patterns.TOTP_CODE)
        }
        fun message(json: String) = (schema.validate(StrictJson.parse(json)) as ObjectSchema.Result.Invalid).message
        assertThat(message("""{"code":123456}""")).isEqualTo(
            "[body.token] Invalid input: expected string, received undefined; [body.code] Invalid input: expected string, received number",
        )
        assertThat(message("""{"token":"x","code":"123456"}""")).isEqualTo("[body.token] Invalid string: must match pattern /^[A-Za-z0-9]{32}$/")
        assertThat(message("""{"token":"${"a".repeat(32)}","code":"123456","rememberMe":false}""")).isEqualTo("[body] Unrecognized key")
        assertThat(message("[]")).isEqualTo("[body] Invalid input: expected object, received array")
        assertThat(schema.validate(StrictJson.parse("""{"token":"${"a".repeat(32)}","code":"123456"}"""))).isInstanceOf(ObjectSchema.Result.Valid::class.java)
        val capped = ObjectSchema.of { string("password", maxLength = 128) }
        assertThat((capped.validate(StrictJson.parse("""{"password":"${"x".repeat(129)}"}""")) as ObjectSchema.Result.Invalid).message)
            .isEqualTo("[body.password] Too big: expected string to have <=128 characters")
        val secret = "s3cret-value"
        assertThat(message("""{"token":"$secret","code":"$secret"}""")).doesNotContain(secret)
    }

    @Test
    fun `H7 contact names refuse raw compatibility, format and Extended-B characters`() {
        assertThat(ContactText.name("  Ada\u00a0Lovelace ")).isEqualTo(ContactText.Result.Ok("Ada Lovelace"))
        assertThat(ContactText.name("Jose\u0301")).isEqualTo(ContactText.Result.Ok("Jos\u00e9"))
        assertThat(ContactText.name("\u0141ukasz")).isEqualTo(ContactText.Result.Ok("\u0141ukasz"))
        for (bad in listOf("\u212aelvin", "a\u01c3b", "a\u200bb", "Ko\uae40", "a\tb", "x\u00d7y", "", "   ", "x\u0308\u0308".replace("x", "\u0300"))) {
            assertThat(ContactText.name(bad)).`as`(bad).isEqualTo(ContactText.Result.Format)
        }
        assertThat(ContactText.name("x".repeat(101))).isEqualTo(ContactText.Result.Length)
        assertThat(ContactText.name("x".repeat(99) + "🪐")).isEqualTo(ContactText.Result.Format)
    }

    @Test
    fun `a person's name in a schema is the contact name's rule, with reasons that never hold the value, under a loose cap`() {
        val schema = ObjectSchema.of { personName("firstName") }
        fun message(value: String) = (schema.validate(StrictJson.parse("""{"firstName":${JsonWriter.write(value)}}""")) as? ObjectSchema.Result.Invalid)?.message
        assertThat(message("  Zoe\u0308 ")).isNull()
        assertThat(PersonName.normalized("  Zoe\u0308\u2019s ")).isEqualTo("Zo\u00eb's")
        assertThat(message("")).isEqualTo("[body.firstName] Too small: expected string to have >=1 characters")
        assertThat(message("\u00a0 ")).isEqualTo("[body.firstName] Too small: expected string to have >=1 characters")
        for (bad in listOf("Ko\uae40", "\u212aelvin", "a\u200bb", "x\u00d7y")) {
            assertThat(message(bad)).`as`(bad).isEqualTo("[body.firstName] Invalid string: must hold only Latin letters, numbers and basic punctuation")
        }
        assertThat(message("x".repeat(101))).isEqualTo("[body.firstName] Too big: expected string to have <=100 characters")
        // Past the cap, the rule isn't run, so the cap's issue is the only one.
        assertThat(message("x".repeat(PersonName.CAP + 1))).isEqualTo("[body.firstName] Too big: expected string to have <=1024 characters")
        assertThat(PersonName.LENGTH_REASON).contains("<=${ContactText.NAME_MAX} ")
    }

    @Test
    fun `contact messages map punctuation and refuse CR`() {
        assertThat(ContactText.message("It\u2019s fine \u2014 really\u2026  \n")).isEqualTo(ContactText.Result.Ok("It's fine - really..."))
        assertThat(ContactText.message("line one\nline\ttwo")).isEqualTo(ContactText.Result.Ok("line one\nline\ttwo"))
        assertThat(ContactText.message("hello\r\n.\r\nthere")).isEqualTo(ContactText.Result.Format)
        assertThat(ContactText.message("short")).isEqualTo(ContactText.Result.Length)
        assertThat(ContactText.message(" ".repeat(20))).isEqualTo(ContactText.Result.Format)
        assertThat(ContactText.message("\u2026".repeat(1700))).isEqualTo(ContactText.Result.Length)
    }

    @Test
    fun `contact text drops JavaScript whitespace at either end before the raw check, as today's trim did, and refuses it inside`() {
        val text = "Hello there friend"
        for (end in listOf("\r\n", "\r", "\u000b", "\u000c", "\u1680", "\u2000", "\u2007", "\u200a", "\u2028", "\u2029", "\u205f", "\u3000", "\ufeff", "\u00a0 \t\n")) {
            assertThat(ContactText.message(text + end)).`as`("message ending in %s", end).isEqualTo(ContactText.Result.Ok(text))
            assertThat(ContactText.message(end + text)).`as`("message starting with %s", end).isEqualTo(ContactText.Result.Ok(text))
            assertThat(ContactText.name("Bob$end")).`as`("name ending in %s", end).isEqualTo(ContactText.Result.Ok("Bob"))
            assertThat(ContactText.name(end + "Bob")).`as`("name starting with %s", end).isEqualTo(ContactText.Result.Ok("Bob"))
        }
        for (inside in listOf("\r", "\u000b", "\u000c", "\u1680", "\u2000", "\u200a", "\u2028", "\u2029", "\u205f", "\u3000", "\ufeff")) {
            assertThat(ContactText.message("Hello$inside there friend")).`as`("message holding %s", inside).isEqualTo(ContactText.Result.Format)
            assertThat(ContactText.name("Bo${inside}b")).`as`("name holding %s", inside).isEqualTo(ContactText.Result.Format)
        }
        assertThat(ContactText.name("Bo\tb")).isEqualTo(ContactText.Result.Format)
        assertThat(ContactText.name("Bo\nb")).isEqualTo(ContactText.Result.Format)
    }

    @Test
    fun `H7 raw characters that NFC folds into allowed ones are refused anywhere in the message and the name`() {
        // U+037E becomes ';', U+1FEF '`', U+212A 'K' and U+212B the name letter U+00C5.
        for (folded in listOf("\u037e", "\u1fef", "\u212a")) {
            assertThat(ContactText.message("Hello there friend$folded")).`as`(folded).isEqualTo(ContactText.Result.Format)
            assertThat(ContactText.name("Bob$folded")).`as`(folded).isEqualTo(ContactText.Result.Format)
        }
        assertThat(ContactText.name("\u212bsa")).isEqualTo(ContactText.Result.Format)
        assertThat(ContactText.name("\u00c5sa")).isEqualTo(ContactText.Result.Ok("\u00c5sa"))
    }

    @Test
    fun `trim is JavaScript's`() {
        assertThat("\ufeff\u00a0 x \u2028\u3000".jsTrim()).isEqualTo("x")
        assertThat("\u001cx".jsTrim()).isEqualTo("\u001cx")
    }
}
