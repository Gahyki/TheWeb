// Checks that the live site signs the owner in with this terminal's setup:
// the password, and the TOTP secret as this BETTER_AUTH_SECRET reads it.
// Needs the same settings as owner:create.
import { openScriptAuth, printStopsPlainly, terminalPrompts } from "./ownerScript.js";
import { checkOwner } from "./ownerSetup.js";

printStopsPlainly();
const { config, auth, end, fromShell } = await openScriptAuth(terminalPrompts, { owner: "database" });

try {
  if (!(await checkOwner(auth, config, terminalPrompts, { secretFromShell: fromShell.secret }))) {
    process.exitCode = 1;
  }
} finally {
  await end();
}
