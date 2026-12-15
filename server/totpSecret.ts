import { symmetricDecrypt } from "better-auth/crypto";
import type { AuthContext } from "./betterAuth.js";

/**
 * The user's TOTP secret, decrypted with BETTER_AUTH_SECRET the way the
 * two-factor plugin does at the code step. null if the user has none;
 * `secret` is undefined if this BETTER_AUTH_SECRET can't read it.
 */
export async function readTotpSecret(context: AuthContext, userId: string) {
  const twoFactor = await context.adapter.findOne<{ secret: string }>({
    model: "twoFactor",
    where: [{ field: "userId", value: userId }],
  });
  if (!twoFactor) {
    return null;
  }
  const secret = await symmetricDecrypt({ key: context.secretConfig, data: twoFactor.secret }).catch(() => undefined);
  return { secret };
}
