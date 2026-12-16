// Signs the owner out on every device; members stay signed in. Needs the same settings as owner:create.
import { openScriptAuth, printStopsPlainly, terminalPrompts } from "./ownerScript.js";
import { signOutEverywhere } from "./ownerSetup.js";

printStopsPlainly();
const { config, auth, end } = await openScriptAuth(terminalPrompts, { owner: "database" });
try {
  await signOutEverywhere(auth, config.ownerEmail);
  console.log(`Signed ${config.ownerEmail} out of every session.`);
} finally {
  await end();
}
