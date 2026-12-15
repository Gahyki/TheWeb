// What the owner scripts share: settings and terminal prompts.
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { type Readable, Writable } from "node:stream";
import { parseAuthConfig } from "../server/authConfig.js";
import { createAuth, createPool } from "../server/betterAuth.js";
import type { Prompts } from "./ownerSetup.js";
import { renderTerminalQr } from "./terminalQr.js";

type Terminal = { input: Readable & { isTTY?: boolean }; output: Writable & { columns?: number } };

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
  // readline needs the width to redraw an answer that wraps.
  Object.defineProperty(shown, "columns", { get: () => output.columns });
  const prompt = createInterface({ input, output: shown, terminal: Boolean(input.isTTY) });
  const answer = prompt.question(question);
  muted = hidden;
  let answered = false;
  try {
    // Sign-in takes the password as typed, so hidden answers keep their spaces.
    const text = await answer;
    answered = true;
    return hidden ? text : text.trim();
  } finally {
    prompt.close();
    // Neither a hidden answer nor Ctrl-C ends the line on screen.
    if (hidden || !answered) {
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

/** A new BETTER_AUTH_SECRET: 32 random bytes in hex, as `openssl rand -hex 32` makes; a double-click selects all of it. */
export const makeSecret = () => randomBytes(32).toString("hex");

/**
 * The settings and auth instance for a script; prefers the direct (unpooled) database URL.
 * A `secret` is used in place of BETTER_AUTH_SECRET.
 */
export function openScriptAuth(secret?: string) {
  const env = {
    ...process.env,
    DATABASE_URL: process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL,
    ...(secret === undefined ? {} : { BETTER_AUTH_SECRET: secret }),
  };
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

/** Prints `uri` as a QR code, only on a terminal: piped or saved output gets the key and URI alone. */
export function showQr(uri: string, output: Writable & { isTTY?: boolean } = process.stdout) {
  if (output.isTTY) {
    output.write(`${renderTerminalQr(uri)}\n`);
  }
}

export const terminalPrompts: Prompts = {
  say: (text) => console.log(text),
  ask,
  askNewPassword,
  showQr,
};
