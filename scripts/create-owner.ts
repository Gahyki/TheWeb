// Creates the owner account (if missing) and sets up TOTP. Run it once, with
// the same BETTER_AUTH_SECRET as production: it encrypts the TOTP secret.
import { ask, askNewPassword, enrollTotp, openScriptAuth } from "./ownerScript.js";
import { createOwner } from "./ownerSetup.js";

const { config, pool, auth } = openScriptAuth();

try {
  const context = await auth.$context;
  const existing = await context.internalAdapter.findUserByEmail(config.ownerEmail);
  if ((existing?.user as { twoFactorEnabled?: boolean | null } | undefined)?.twoFactorEnabled) {
    throw new Error(
      `Two-factor sign-in is already set up for ${config.ownerEmail}. To start over, run npm run owner:reset.`,
    );
  }
  let password: string;
  if (existing) {
    password = await ask(`Password for ${config.ownerEmail}: `, true);
  } else {
    password = await askNewPassword(`Password for ${config.ownerEmail}`);
    await createOwner(auth, config.ownerEmail, password);
    console.log("Account created.");
  }
  await enrollTotp(auth, config.ownerEmail, password);
} finally {
  await pool.end();
}
