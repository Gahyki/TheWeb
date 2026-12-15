// Opens, lists and cancels member invites: npm run owner:invite <email> | list | cancel <email>.
// Needs the same settings as owner:create; the owner account must exist.
import { runInviteScript } from "./inviteCommand.js";
import { openScriptAuth } from "./ownerScript.js";

const { config, pool, auth } = openScriptAuth();
try {
  process.exitCode = await runInviteScript(auth, config, process.argv.slice(2), (text) => console.log(text));
} finally {
  await pool.end();
}
