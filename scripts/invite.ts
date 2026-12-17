// Opens, lists and cancels invites: npm run owner:invite <email> [member|premium] | list | cancel <email>.
// Needs the same settings as owner:create; the owner account must exist.
import { INVITE_USAGE, parseInviteArgs, runInviteScript } from "./inviteCommand.js";
import { openScriptAuth, printStopsPlainly, terminalPrompts } from "./ownerScript.js";

printStopsPlainly();
const args = process.argv.slice(2);
if (parseInviteArgs(args) === null) {
  console.log(INVITE_USAGE);
  process.exitCode = 1;
} else {
  const { config, auth, end } = await openScriptAuth(terminalPrompts, { owner: "database" });
  try {
    process.exitCode = await runInviteScript(auth, config, args, (text) => console.log(text));
  } finally {
    await end();
  }
}
