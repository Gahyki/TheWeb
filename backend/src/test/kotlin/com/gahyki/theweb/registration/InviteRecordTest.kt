package com.gahyki.theweb.registration

import com.gahyki.theweb.contract.Role
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import java.security.MessageDigest
import java.util.Base64


private const val MEMBER = "member@example.com"
class InviteRecordTest {
    @Test
    fun `an invite's value round-trips in the TypeScript backend's exact form, and anything else isn't an invite`() {
        for (role in Role.INVITABLE) {
            val record = InviteRecord(MEMBER, role, 1_765_584_000_000, 2, InviteSetup("s", "b"))
            val text = record.serialize()
            assertThat(text).isEqualTo(
                """{"kind":"invite","email":"member@example.com","role":"$role","createdAt":1765584000000,"wrongCodes":2,"setup":{"secret":"s","backupCodes":"b"}}""",
            )
            assertThat(text).startsWith(InviteRecord.VALUE_PREFIX)
            assertThat(InviteRecord.parse(text)).isEqualTo(record)
        }
        assertThat(InviteRecord(MEMBER, Role.MEMBER, 1, 0).serialize())
            .isEqualTo("""{"kind":"invite","email":"member@example.com","role":"member","createdAt":1,"wrongCodes":0}""")
        for (value in listOf(
            "user-id",
            "0",
            "{}",
            "null",
            "[]",
            """{"kind":"invite","email":1}""",
            """{"kind":"other","email":"a","createdAt":1,"wrongCodes":0}""",
            """{"kind":"invite","email":"a","createdAt":1,"wrongCodes":0,"setup":{}}""",
            """{"kind":"invite","email":"a","createdAt":1,"wrongCodes":0,"setup":null}""",
            """{"kind":"invite","email":"a","createdAt":1,"wrongCodes":0,"setup":{"secret":"s","backupCodes":2}}""",
            """{"kind":"invite","email":"a","role":"owner","createdAt":1,"wrongCodes":0}""",
            """{"kind":"invite","email":"a","role":"admin","createdAt":1,"wrongCodes":0}""",
            """{"kind":"invite","email":"a","role":"Member","createdAt":1,"wrongCodes":0}""",
            """{"kind":"invite","email":"a","role":null,"createdAt":1,"wrongCodes":0}""",
            """{"kind":"invite","email":"a","createdAt":1.5,"wrongCodes":0}""",
            """{"kind":"invite","email":"a","createdAt":"1","wrongCodes":0}""",
            """{"kind":"invite","email":"a","createdAt":9007199254740992,"wrongCodes":0}""",
            """{"kind":"invite","email":"a","createdAt":1,"wrongCodes":1e400}""",
            """{"kind":"invite","email":"a","createdAt":1}""",
        )) {
            assertThat(InviteRecord.parse(value)).`as`(value).isNull()
        }
    }

    @Test
    fun `an invite from before the premium role, with no role, is a member's, and unknown keys are dropped`() {
        assertThat(InviteRecord.parse("""{"kind":"invite","email":"a@example.com","createdAt":1,"wrongCodes":0}"""))
            .isEqualTo(InviteRecord("a@example.com", Role.MEMBER, 1, 0))
        val extra = InviteRecord.parse("""{"kind":"invite","email":"a@example.com","role":"premium","createdAt":1,"wrongCodes":0,"x":true,"setup":{"secret":"s","backupCodes":"b","y":1}}""")
        assertThat(extra).isEqualTo(InviteRecord("a@example.com", Role.PREMIUM, 1, 0, InviteSetup("s", "b")))
        assertThat(extra!!.serialize()).doesNotContain("\"x\"").doesNotContain("\"y\"")
    }

    @Test
    fun `safe integers follow JSON parse, so a whole number written another way still counts`() {
        for ((text, expected) in listOf("1e3" to 1000L, "1000.0" to 1000L, "-0" to 0L, "9007199254740991" to 9007199254740991L)) {
            assertThat(InviteRecord.parse("""{"kind":"invite","email":"a","createdAt":$text,"wrongCodes":0}""")?.createdAt).`as`(text).isEqualTo(expected)
        }
    }

    @Test
    fun `the stored identifier is base64url of SHA-256 over invite and the token, with a plain fallback`() {
        val token = "a".repeat(16) + "B".repeat(16)
        val expected = Base64.getUrlEncoder().withoutPadding().encodeToString(MessageDigest.getInstance("SHA-256").digest("invite:$token".toByteArray()))
        assertThat(InviteRecord.hashedIdentifier(token)).isEqualTo(expected).hasSize(43).doesNotContain(token)
        assertThat(InviteRecord.plainIdentifier(token)).isEqualTo("invite:$token")
    }

    @Test
    fun `a record's text names no email or setup`() {
        val record = InviteRecord(MEMBER, Role.MEMBER, 1, 0, InviteSetup("cipher-secret", "cipher-codes"))
        assertThat(record.toString()).doesNotContain(MEMBER).doesNotContain("cipher")
    }
}
