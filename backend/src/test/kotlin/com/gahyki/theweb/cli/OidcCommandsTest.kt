package com.gahyki.theweb.cli

import com.gahyki.theweb.config.OidcSettings
import com.gahyki.theweb.config.SettingError
import com.gahyki.theweb.crypto.SigningKey
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Test

/** oidc:key and oidc:client: no settings, no database, and each secret on screen once. */
class OidcCommandsTest {
    private fun run(vararg args: String, prompts: Typed = Typed()) = runCli(null, args.toList(), emptyMap(), prompts)

    @Test
    fun `oidc key prints a new key OIDC_SIGNING_KEY takes, its key id, where it goes, and nothing else of it`() {
        val first = run("oidc:key")
        assertThat(first.code).isZero()
        assertThat(first.stderr).isEmpty()
        val pem = first.said[1]
        val key = SigningKey.parsePem(pem)
        assertThat(key.publicKey.modulus.bitLength()).isEqualTo(2048)
        assertThat(first.said).containsExactly(
            "A new OIDC_SIGNING_KEY, RSA 2048 bits, key id ${key.kid}:",
            pem,
            "Store it in Vercel as a Production-only, sensitive environment variable named OIDC_SIGNING_KEY, line breaks included (or each written as \\n), and redeploy. Keep no other copy: if it is lost, make a new one.",
            "Then clear the terminal's scrollback.",
        )
        assertThat(pem).startsWith("-----BEGIN PRIVATE KEY-----\n").endsWith("\n-----END PRIVATE KEY-----")
        // As a one-line environment value, too.
        assertThat(SigningKey.parsePem(pem.replace("\n", "\\n")).kid).isEqualTo(key.kid)
        val body = pem.lines()[1]
        assertThat(first.said.joinToString("\n").split(body)).hasSize(2)
        assertThat(SigningKey.parsePem(run("oidc:key").said[1]).kid).isNotEqualTo(key.kid)
    }

    @Test
    fun `oidc client prints a new secret once and the entry OIDC_CLIENTS takes, which holds only its hash`() {
        val redirect = "https://archive.gahyki.com/api/auth/callback"
        val run = run("oidc:client", "archive", redirect, "https://archive.gahyki.com/api/auth/callback?next=1")
        assertThat(run.code).isZero()
        assertThat(run.stderr).isEmpty()
        val secret = run.said[1].removePrefix("  ")
        assertThat(secret).matches("[A-Za-z0-9_-]{43}")
        val entry = run.said[3].removePrefix("  ")
        assertThat(entry).isEqualTo(
            """{"id":"archive","redirectUris":["$redirect","$redirect?next=1"],"secretSha256":["${OidcSettings.secretHash(secret)}"]}""",
        )
        assertThat(run.said).containsExactly(
            "A new client secret for archive, shown this once. Give it to the app; TheWeb keeps only its SHA-256:",
            "  $secret",
            "Its OIDC_CLIENTS entry:",
            "  $entry",
            "OIDC_CLIENTS is a JSON array of entries, one per app: [$entry] for this app alone.",
            "Store it in Vercel as a Production-only, sensitive environment variable: the secret in the app's project, and OIDC_CLIENTS in TheWeb's; then redeploy each. " +
                "Keep the OIDC_CLIENTS array in your password manager too: Vercel won't show it again, and a new secret or another app needs it. Then clear the terminal's scrollback.",
        )
        assertThat(run.said.joinToString("\n").split(secret)).hasSize(2)
        val client = OidcSettings.parseClients("[$entry]", localHttp = false).single()
        assertThat(client.id).isEqualTo("archive")
        assertThat(client.redirectUris).containsExactly(redirect, "$redirect?next=1")
        assertThat(client.secretMatches(secret)).isTrue()
        assertThat(client.secretMatches(run("oidc:client", "archive", redirect).said[1].removePrefix("  "))).isFalse()
    }

    @Test
    fun `an http redirect URI is taken for a local run, with a note that production refuses it`() {
        val run = run("oidc:client", "local-app", "http://127.0.0.1:8080/api/auth/callback")
        assertThat(run.code).isZero()
        assertThat(run.said).contains("An http redirect URI works only while BETTER_AUTH_URL is http on a loopback or *.localhost host too.")
        val entry = run.said[3].removePrefix("  ")
        assertThat(OidcSettings.parseClients("[$entry]", localHttp = true).single().id).isEqualTo("local-app")
        assertThatThrownBy { OidcSettings.parseClients("[$entry]", localHttp = false) }.isInstanceOf(SettingError::class.java)
        assertThat(run("oidc:client", "app", "https://app.example/cb").said).noneMatch { it.startsWith("An http redirect URI") }
    }

    @Test
    fun `a wrong shape prints the usage, and an id or redirect URI OIDC_CLIENTS would refuse is refused before any secret`() {
        val tooMany = (1..6).map { "https://app.example/cb$it" }
        for (args in listOf(emptyList(), listOf("archive"), listOf("archive") + tooMany)) {
            val shaped = run("oidc:client", *args.toTypedArray())
            assertThat(listOf(shaped.code, shaped.said, shaped.stderr)).describedAs(args.joinToString(" ")).containsExactly(1, listOf(OidcClientCommand.USAGE), "")
        }
        val refused = mapOf(
            listOf("Archive", "https://app.example/cb") to "The client id must match ^[a-z][a-z0-9-]{0,31}$.",
            listOf("a".repeat(33), "https://app.example/cb") to "The client id must match ^[a-z][a-z0-9-]{0,31}$.",
            listOf("archive", "https://app.example/cb", "https://app.example/cb") to "Each redirect URI must be different.",
            listOf("archive", "https://app.example/cb", "https://App.example/cb") to "Redirect URI 2: each redirect URI must be an absolute https URL of at most 512 characters, in lowercase scheme and host, with no fragment or user info.",
            listOf("archive", "https://app.example/cb#x") to "Redirect URI 1: each redirect URI must be an absolute https URL of at most 512 characters, in lowercase scheme and host, with no fragment or user info.",
            listOf("archive", "https://someone@app.example/cb") to "Redirect URI 1: each redirect URI must be an absolute https URL of at most 512 characters, in lowercase scheme and host, with no fragment or user info.",
            listOf("archive", "/api/auth/callback") to "Redirect URI 1: each redirect URI must be an absolute https URL of at most 512 characters, in lowercase scheme and host, with no fragment or user info.",
            listOf("archive", "http://app.example/cb") to "Redirect URI 1: an http redirect URI needs a loopback or *.localhost host, and BETTER_AUTH_URL itself http on one.",
        )
        for ((args, message) in refused) {
            val run = run("oidc:client", *args.toTypedArray())
            assertThat(listOf(run.code, run.said, run.stderr)).describedAs(args.joinToString(" ")).containsExactly(1, emptyList<String>(), "Error: $message\n")
        }
    }

    @Test
    fun `off a terminal both stop before making anything, and oidc key takes no arguments`() {
        for (args in listOf(listOf("oidc:key"), listOf("oidc:client", "archive", "https://app.example/cb"))) {
            val stopped = run(*args.toTypedArray(), prompts = Typed(interactive = false))
            assertThat(listOf(stopped.code, stopped.said, stopped.stderr)).describedAs(args[0]).containsExactly(1, emptyList<String>(), "Error: ${Cli.SECRET_STOP}\n")
        }
        val extra = run("oidc:key", "now")
        assertThat(listOf(extra.code, extra.said, extra.stderr)).containsExactly(1, emptyList<String>(), "Usage: npm run oidc:key\n")
    }
}
