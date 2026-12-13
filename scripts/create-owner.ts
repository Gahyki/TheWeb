// Creates the owner account (if missing) and sets up TOTP. Run it once, with
// the same BETTER_AUTH_SECRET as production: it encrypts the TOTP secret.
import { openScriptAuth, terminalPrompts } from "./ownerScript.js";
import { createOwnerIfMissing, enrollTotp } from "./ownerSetup.js";

const { config, pool, auth } = openScriptAuth();

try {
  const password = await createOwnerIfMissing(auth, config.ownerEmail, terminalPrompts);
  await enrollTotp(auth, config.ownerEmail, password, terminalPrompts);
} finally {
  await pool.end();
}
