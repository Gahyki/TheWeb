package com.gahyki.theweb.cli

import com.gahyki.theweb.config.OidcSettings
import com.gahyki.theweb.crypto.SigningKey
import com.gahyki.theweb.invites.OwnerError
import com.gahyki.theweb.json.JsonWriter
import com.gahyki.theweb.json.obj
import java.security.SecureRandom

/** Where each value these commands print belongs, and nowhere else. */
private const val STORE = "Store it in Vercel as a Production-only, sensitive environment variable"
private const val SCROLLBACK = "Then clear the terminal's scrollback."
private const val KEEP_CLIENTS = "Keep the OIDC_CLIENTS array in your password manager too: Vercel won't show it again, and a new secret or another app needs it."

/** oidc:key: a new OIDC_SIGNING_KEY, printed once. Needs no settings or database. */
object OidcKeyCommand {
    fun run(say: (String) -> Unit, random: SecureRandom = SecureRandom()): Int {
        val key = SigningKey.generate(random)
        say("A new OIDC_SIGNING_KEY, RSA 2048 bits, key id ${key.kid}:")
        say(key.pem().trimEnd())
        say("$STORE named OIDC_SIGNING_KEY, line breaks included (or each written as \\n), and redeploy. Keep no other copy: if it is lost, make a new one.")
        say(SCROLLBACK)
        return 0
    }
}

data class ClientArgs(val id: String, val redirectUris: List<String>)

/** oidc:client: a new client secret and the OIDC_CLIENTS entry that holds its hash. Needs no settings or database. */
object OidcClientCommand {
    val USAGE = listOf(
        "Usage:",
        "  npm run oidc:client <id> <redirect-uri>...  Make a client secret and its OIDC_CLIENTS entry, with 1 to ${OidcSettings.MAX_REDIRECTS} redirect URIs",
    ).joinToString("\n")

    /** The arguments, or null when they don't fit USAGE; a bad id or redirect URI is refused, as OIDC_CLIENTS would refuse it. */
    fun parse(args: List<String>): ClientArgs? {
        if (args.size !in 2..OidcSettings.MAX_REDIRECTS + 1) return null
        val id = args[0]
        if (!OidcSettings.CLIENT_ID.matches(id)) throw OwnerError("The client id must match ^[a-z][a-z0-9-]{0,31}$.")
        val uris = args.drop(1)
        if (uris.toSet().size != uris.size) throw OwnerError("Each redirect URI must be different.")
        uris.forEachIndexed { index, uri ->
            // http is only for local runs, which the note after the entry explains.
            OidcSettings.redirectRefusal(uri, localHttp = true)?.let { throw OwnerError("Redirect URI ${index + 1}: $it") }
        }
        return ClientArgs(id, uris)
    }

    fun run(command: ClientArgs, say: (String) -> Unit, random: SecureRandom = SecureRandom()): Int {
        val secret = SigningKey.base64Url(ByteArray(SECRET_BYTES).also(random::nextBytes))
        val entry = JsonWriter.write(obj("id" to command.id, "redirectUris" to command.redirectUris, "secretSha256" to listOf(OidcSettings.secretHash(secret))))
        say("A new client secret for ${command.id}, shown this once. Give it to the app; TheWeb keeps only its SHA-256:")
        say("  $secret")
        say("Its OIDC_CLIENTS entry:")
        say("  $entry")
        say("OIDC_CLIENTS is a JSON array of entries, one per app: [$entry] for this app alone.")
        if (command.redirectUris.any { it.startsWith("http://") }) {
            say("An http redirect URI works only while BETTER_AUTH_URL is http on a loopback or *.localhost host too.")
        }
        say("$STORE: the secret in the app's project, and OIDC_CLIENTS in TheWeb's; then redeploy each. $KEEP_CLIENTS $SCROLLBACK")
        return 0
    }

    /** 43 characters of base64url, which form-encoding leaves unchanged. */
    private const val SECRET_BYTES = 32
}
