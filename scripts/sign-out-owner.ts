// Signs the owner out on every device; members stay signed in. Needs the same settings as owner:create.
import { openScriptAuth } from "./ownerScript.js";
import { signOutEverywhere } from "./ownerSetup.js";

const { config, pool, auth } = openScriptAuth();
try {
  await signOutEverywhere(auth, config.ownerEmail);
  console.log(`Signed ${config.ownerEmail} out of every session.`);
} finally {
  await pool.end();
}
