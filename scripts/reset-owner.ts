// Deletes the owner and sets the account up again with a new password and
// TOTP, then checks that the live site signs in with it; members' accounts
// stay. Run it with the production BETTER_AUTH_SECRET, after any rotation.
import { openScriptAuth, terminalPrompts } from "./ownerScript.js";
import { finishSetup, resetOwner } from "./ownerSetup.js";

const { config, pool, auth } = openScriptAuth();

try {
  const password = await resetOwner(auth, config, terminalPrompts);
  if (!(await finishSetup(auth, config, password, terminalPrompts))) {
    process.exitCode = 1;
  }
} finally {
  await pool.end();
}
