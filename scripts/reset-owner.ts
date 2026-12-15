// Deletes the owner and sets the account up again with a new password and
// TOTP, then checks that the live site signs in with it; members' accounts
// stay. Run it with the production BETTER_AUTH_SECRET, or let it make a new one.
import { makeSecret, openScriptAuth, terminalPrompts } from "./ownerScript.js";
import { finishSetup, resetOwner, wantsNewSecret } from "./ownerSetup.js";

const newSecret = (await wantsNewSecret(terminalPrompts)) ? makeSecret() : undefined;
const { config, pool, auth } = openScriptAuth(newSecret);

try {
  const password = await resetOwner(auth, config, terminalPrompts, newSecret);
  if (!(await finishSetup(auth, config, password, terminalPrompts, { madeNewSecret: newSecret !== undefined }))) {
    process.exitCode = 1;
  }
} finally {
  await pool.end();
}
