// What the owner scripts share: settings, prompts, and TOTP setup.
import { createInterface } from "node:readline/promises";
import { type Readable, Writable } from "node:stream";
import { parseAuthConfig } from "../server/authConfig.js";
import { type Auth, createAuth, createPool } from "../server/betterAuth.js";
import { beginTotpEnrollment, finishTotpEnrollment } from "./ownerSetup.js";

type Terminal = { input: Readable & { isTTY?: boolean }; output: Writable };

export async function ask(
  question: string,
  hidden = false,
  { input, output }: Terminal = { input: process.stdin, output: process.stdout },
) {
  let muted = false;
  const shown = new Writable({
    write(chunk, _encoding, done) {
      if (!muted) {
        output.write(chunk);
      }
      done();
    },
  });
  const prompt = createInterface({ input, output: shown, terminal: Boolean(input.isTTY) });
  const answer = prompt.question(question);
  muted = hidden;
  try {
    // Sign-in takes the password as typed, so hidden answers keep their spaces.
    const text = await answer;
    return hidden ? text : text.trim();
  } finally {
    prompt.close();
    if (hidden) {
      output.write("\n");
    }
  }
}

/** Asks for a password twice and returns it once both match. */
export async function askNewPassword(label: string, terminal?: Terminal) {
  const password = await ask(`${label}: `, true, terminal);
  if ((await ask("Repeat the password: ", true, terminal)) !== password) {
    throw new Error("The passwords do not match.");
  }
  return password;
}

/** The settings and auth instance for a script; prefers the direct (unpooled) database URL. */
export function openScriptAuth() {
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
  return { config, pool, auth: createAuth(config, pool, "script") };
}

/** Sets up TOTP for the owner, then prints the backup codes once. */
export async function enrollTotp(auth: Auth, email: string, password: string) {
  const enrollment = await beginTotpEnrollment(auth, email, password);
  const secret = new URL(enrollment.totpURI).searchParams.get("secret");
  console.log("\nAdd this to your authenticator app (setup key, time-based):");
  console.log(`  Key: ${secret}`);
  console.log(`  URI: ${enrollment.totpURI}\n`);
  await finishTotpEnrollment(auth, enrollment, (retry) =>
    ask(retry ? "That code is wrong; try again: " : "Enter the 6-digit code from the app: "),
  );

  console.log("\nTwo-factor sign-in is on, and every session was signed out.");
  console.log("Backup codes (each works once; store them offline now, they are not shown again):");
  for (const code of enrollment.backupCodes) {
    console.log(`  ${code}`);
  }
}
