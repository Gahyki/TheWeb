// Signs the owner out on every device. Needs the same settings as owner:create.
import { scriptAuth } from "./ownerPrompt.js";
import { signOutEverywhere } from "./ownerSetup.js";

const { config, pool, auth } = scriptAuth();
try {
  await signOutEverywhere(auth, config.ownerEmail);
  console.log(`Signed ${config.ownerEmail} out of every session.`);
} finally {
  await pool.end();
}
