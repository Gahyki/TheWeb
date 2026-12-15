import { symmetricDecrypt } from "better-auth/crypto";
import type { AuthContext } from "./betterAuth.js";

/**
 * A stored TOTP secret, decrypted with BETTER_AUTH_SECRET as the two-factor
 * plugin does at the code step; undefined if this BETTER_AUTH_SECRET can't.
 * The plugin also decodes `base32:` secrets imported from elsewhere, which
 * setup never writes.
 */
export function decryptTotpSecret(context: AuthContext, stored: string) {
  return symmetricDecrypt({ key: context.secretConfig, data: stored }).catch(() => undefined);
}
