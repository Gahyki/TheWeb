// Creates the owner account (if missing) and sets up TOTP, then checks that
// the live site signs in with it. Use the same BETTER_AUTH_SECRET as
// production: it encrypts the TOTP secret.
import { openScriptAuth, terminalPrompts } from "./ownerScript.js";
import { createOwnerIfMissing, finishSetup } from "./ownerSetup.js";

const { config, auth, end } = await openScriptAuth(terminalPrompts, { owner: "ask" });

try {
  const password = await createOwnerIfMissing(auth, config.ownerEmail, terminalPrompts);
  if (!(await finishSetup(auth, config, password, terminalPrompts))) {
    process.exitCode = 1;
  }
} finally {
  await end();
}
