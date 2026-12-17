// Moves an invited account between member and premium: npm run owner:role <email> premium|member.
// Needs the same settings as owner:create; the owner account must exist.
import { openScriptAuth, printStopsPlainly, terminalPrompts } from "./ownerScript.js";
import { parseRoleArgs, ROLE_USAGE, runRoleScript } from "./roleCommand.js";

printStopsPlainly();
const args = process.argv.slice(2);
if (parseRoleArgs(args) === null) {
  console.log(ROLE_USAGE);
  process.exitCode = 1;
} else {
  const { config, auth, end } = await openScriptAuth(terminalPrompts, { owner: "database" });
  try {
    process.exitCode = await runRoleScript(auth, config, args, (text) => console.log(text));
  } finally {
    await end();
  }
}
