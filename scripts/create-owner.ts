// Creates the owner account (if missing) and sets up TOTP. Run it once, with
// the same BETTER_AUTH_SECRET as production: it encrypts the TOTP secret.
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { parseAuthConfig } from "../server/authConfig.js";
import { createAuth, createPool } from "../server/betterAuth.js";
import { beginTotpEnrollment, createOwner, finishTotpEnrollment } from "./ownerSetup.js";

async function ask(question: string, hidden = false) {
  let muted = false;
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!muted) {
        process.stdout.write(chunk);
      }
      done();
    },
  });
  const prompt = createInterface({ input: process.stdin, output, terminal: Boolean(process.stdin.isTTY) });
  const answer = prompt.question(question);
  muted = hidden;
  try {
    return (await answer).trim();
  } finally {
    prompt.close();
    if (hidden) {
      process.stdout.write("\n");
    }
  }
}

const env = { ...process.env, DATABASE_URL: process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL };
const settings = parseAuthConfig(env, []);
if (!("config" in settings)) {
  throw new Error(
    "error" in settings
      ? settings.error
      : "Set BETTER_AUTH_URL, BETTER_AUTH_SECRET, DATABASE_URL and AUTH_OWNER_EMAIL.",
  );
}
const { config } = settings;
const pool = createPool(config.databaseUrl);
const auth = createAuth(config, pool, "script");

try {
  const context = await auth.$context;
  const existing = await context.internalAdapter.findUserByEmail(config.ownerEmail);
  if ((existing?.user as { twoFactorEnabled?: boolean | null } | undefined)?.twoFactorEnabled) {
    throw new Error(`Two-factor sign-in is already set up for ${config.ownerEmail}.`);
  }
  const password = await ask(`Password for ${config.ownerEmail}: `, true);
  if (!existing) {
    if ((await ask("Repeat the password: ", true)) !== password) {
      throw new Error("The passwords do not match.");
    }
    await createOwner(auth, config.ownerEmail, password);
    console.log("Account created.");
  }

  const enrollment = await beginTotpEnrollment(auth, config.ownerEmail, password);
  const secret = new URL(enrollment.totpURI).searchParams.get("secret");
  console.log("\nAdd this to your authenticator app (setup key, time-based):");
  console.log(`  Key: ${secret}`);
  console.log(`  URI: ${enrollment.totpURI}\n`);
  await finishTotpEnrollment(auth, enrollment, await ask("Enter the 6-digit code from the app: "));

  console.log("\nTwo-factor sign-in is on, and every session was signed out.");
  console.log("Backup codes (each works once; store them offline now, they are not shown again):");
  for (const code of enrollment.backupCodes) {
    console.log(`  ${code}`);
  }
} finally {
  await pool.end();
}
