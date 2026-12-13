// Deletes the owner and sets the account up again with a new password and
// TOTP. Run it with the production BETTER_AUTH_SECRET, after any rotation.
import { ask, askNewPassword, enrollTotp, openScriptAuth } from "./ownerScript.js";
import { resetOwner } from "./ownerSetup.js";

const { config, pool, auth } = openScriptAuth();

try {
  const say = (text: string) => console.log(text);
  const password = await resetOwner(auth, config.ownerEmail, { say, ask, askNewPassword });
  await enrollTotp(auth, config.ownerEmail, password);
} finally {
  await pool.end();
}
