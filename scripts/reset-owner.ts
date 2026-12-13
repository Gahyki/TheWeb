// Deletes the owner and sets the account up again with a new password and
// TOTP. Run it with the production BETTER_AUTH_SECRET, after any rotation.
import { openScriptAuth, terminalPrompts } from "./ownerScript.js";
import { enrollTotp, resetOwner } from "./ownerSetup.js";

const { config, pool, auth } = openScriptAuth();

try {
  const password = await resetOwner(auth, config.ownerEmail, terminalPrompts);
  await enrollTotp(auth, config.ownerEmail, password, terminalPrompts);
} finally {
  await pool.end();
}
