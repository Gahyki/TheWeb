// Deletes the owner and sets the account up again with a new password and
// TOTP. Run it with the production BETTER_AUTH_SECRET, after any rotation.
import { ask, askNewPassword, enrollTotp, scriptAuth } from "./ownerPrompt.js";
import { checkNewPassword, createOwner, deleteOwner, isCurrentPassword, readSignInRecord } from "./ownerSetup.js";

const { config, pool, auth } = scriptAuth();

try {
  if (!(await (await auth.$context).internalAdapter.findUserByEmail(config.ownerEmail))) {
    throw new Error(`No account for ${config.ownerEmail}; run npm run owner:create.`);
  }
  const record = await readSignInRecord(auth, config.ownerEmail);
  console.log("Sign-in record (save it: the reset deletes it):");
  console.log(JSON.stringify(record, null, 2));
  if ((await ask(`\nType ${config.ownerEmail} to delete the account and set it up again: `)) !== config.ownerEmail) {
    throw new Error("Not confirmed; nothing changed.");
  }
  const password = await askNewPassword(`New password for ${config.ownerEmail}`);
  await checkNewPassword(auth, password);
  if (await isCurrentPassword(auth, config.ownerEmail, password)) {
    throw new Error("That is the current password; choose a new one. Nothing changed.");
  }
  console.log(
    "Deleting the account. If this stops before the new code is accepted, run npm run owner:create to finish;" +
      " after that, run npm run owner:reset again.",
  );
  await deleteOwner(auth, config.ownerEmail);
  await createOwner(auth, config.ownerEmail, password);
  await enrollTotp(auth, config.ownerEmail, password);
} finally {
  await pool.end();
}
