// Checks that the live site signs the owner in with this terminal's setup:
// the password, and the TOTP secret as this BETTER_AUTH_SECRET reads it.
// Needs the same settings as owner:create.
import { openScriptAuth, terminalPrompts } from "./ownerScript.js";
import { checkOwner } from "./ownerSetup.js";

const { config, auth, end } = await openScriptAuth(terminalPrompts, { owner: "database" });

try {
  if (!(await checkOwner(auth, config, terminalPrompts))) {
    process.exitCode = 1;
  }
} finally {
  await end();
}
