// Deletes the owner and sets the account up again with a new password and
// TOTP, then checks that the live site signs in with it; premium and member
// accounts stay. Use the production BETTER_AUTH_SECRET, or let it make a new one.
import { chooseResetSecret, openScriptAuth, printStopsPlainly, terminalPrompts } from "./ownerScript.js";
import { finishSetup, type NewSecret, resetOwner } from "./ownerSetup.js";

printStopsPlainly();
let newSecret: NewSecret | undefined;
const { config, auth, end } = await openScriptAuth(terminalPrompts, {
  owner: "database",
  secret: async (shell) => {
    const { secret, made } = await chooseResetSecret(terminalPrompts, shell);
    if (made && secret) {
      newSecret = { value: secret, oldInShell: Boolean(shell) };
    }
    return secret;
  },
});

try {
  const password = await resetOwner(auth, config, terminalPrompts, newSecret);
  if (!(await finishSetup(auth, config, password, terminalPrompts, { newSecret }))) {
    process.exitCode = 1;
  }
} finally {
  await end();
}
