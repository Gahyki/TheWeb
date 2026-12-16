// What the owner scripts share: settings and terminal prompts.
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { type Readable, Writable } from "node:stream";
import type { BetterAuthOptions } from "better-auth";
import { parseAuthConfig, parseBaseUrl, parseDatabaseUrl, parseOwnerEmail, parseSecret } from "../server/authConfig.js";
import { createAuth, createPool } from "../server/betterAuth.js";
import { ownerEmailOf, type Prompts, wantsNewSecret } from "./ownerSetup.js";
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

/** The sign-in host the owner scripts use when BETTER_AUTH_URL is unset and the owner presses Enter. */
export const DEFAULT_SITE = "https://app.gahyki.com";

export const PASTE_SECRET = "Paste BETTER_AUTH_SECRET (hidden): ";
export const PASTE_OR_KEEP_SECRET = "Paste BETTER_AUTH_SECRET, or press Enter to use the one in this shell (hidden): ";

/** The prompts, and whether stdin is a terminal: only then do the scripts ask for settings the shell doesn't export. */
export type ScriptPrompts = Prompts & { interactive: boolean };

/**
 * The direct (unpooled) database URL: DATABASE_URL_UNPOOLED or DATABASE_URL from the shell, else pasted on a
 * terminal. Undefined off a terminal without one.
 */
export async function databaseUrlOf(env: NodeJS.ProcessEnv, { ask, interactive }: Pick<ScriptPrompts, "ask" | "interactive">) {
  const shell = env.DATABASE_URL_UNPOOLED || env.DATABASE_URL;
  if (shell || !interactive) {
    return shell;
  }
  const pasted = (await ask("Paste the direct (unpooled) database URL (hidden): ", true)).trim();
  parseDatabaseUrl(pasted);
  return pasted;
}

/** Opens a script's database; tests pass their own. */
export type Connect = (databaseUrl: string) => { database: BetterAuthOptions["database"]; end: () => Promise<void> };

const postgres: Connect = (databaseUrl) => {
  const pool = createPool(databaseUrl);
  return { database: pool, end: () => pool.end() };
};

export type ScriptOptions = {
  /** Where the owner's email comes from when AUTH_OWNER_EMAIL is unset: asked (owner:create), or the owner account's. */
  owner: "ask" | "database";
  /**
   * Decides BETTER_AUTH_SECRET in place of the shell's or a pasted one (owner:reset); it gets the shell's. On a
   * terminal it runs first; off one, once the other settings are exported and check out.
   */
  secret?: (shell: string | undefined) => Promise<string | undefined>;
  env?: NodeJS.ProcessEnv;
  connect?: Connect;
};

/**
 * The settings and auth instance for a script. Values exported in the shell are used without asking; off a
 * terminal, a missing one is an error. `end` closes the database; `fromShell` says whether the owner's email and
 * the secret came from the shell.
 */
export async function openScriptAuth(
  prompts: ScriptPrompts,
  { owner, secret, env = process.env, connect = postgres }: ScriptOptions,
) {
  let opened: ReturnType<Connect> | undefined;
  const openOnce: Connect = (databaseUrl) => (opened ??= connect(databaseUrl));
  try {
    const settings = prompts.interactive
      ? await askSettings(prompts, env, { owner, secret }, openOnce)
      : await shellSettings(prompts, env, secret);
    const parsed = parseAuthConfig(settings);
    if (!("config" in parsed)) {
      throw new Error(
        "error" in parsed ? parsed.error : "Set BETTER_AUTH_URL, BETTER_AUTH_SECRET, DATABASE_URL and AUTH_OWNER_EMAIL.",
      );
    }
    const { config } = parsed;
    const { database, end } = openOnce(config.databaseUrl);
    const fromShell = {
      ownerEmail: Boolean(env.AUTH_OWNER_EMAIL),
      secret: Boolean(env.BETTER_AUTH_SECRET) && settings.BETTER_AUTH_SECRET === env.BETTER_AUTH_SECRET,
    };
    return { config, auth: createAuth(config, database, "script"), end, fromShell };
  } catch (error) {
    await opened?.end();
    throw error;
  }
}

/** Checks the values exported in the shell. */
function checkExported(env: NodeJS.ProcessEnv, secret: ScriptOptions["secret"]) {
  const exported: [string | undefined, (value: string) => string][] = [
    [env.BETTER_AUTH_URL, parseBaseUrl],
    [env.DATABASE_URL_UNPOOLED || env.DATABASE_URL, parseDatabaseUrl],
    [env.AUTH_OWNER_EMAIL, parseOwnerEmail],
    // owner:reset's yes path doesn't use it; its secret is checked once chosen.
    [secret ? undefined : env.BETTER_AUTH_SECRET, parseSecret],
  ];
  for (const [value, parse] of exported) {
    if (value) {
      parse(value);
    }
  }
}

/**
 * Off a terminal: the shell's settings. owner:reset's yes or no can't supply the others, so it is asked only once
 * they are exported and check out; a missing one is left to parseAuthConfig's error.
 */
async function shellSettings(prompts: ScriptPrompts, env: NodeJS.ProcessEnv, secret: ScriptOptions["secret"]) {
  const settings: NodeJS.ProcessEnv = {
    BETTER_AUTH_URL: env.BETTER_AUTH_URL,
    BETTER_AUTH_SECRET: env.BETTER_AUTH_SECRET,
    DATABASE_URL: await databaseUrlOf(env, prompts),
    AUTH_OWNER_EMAIL: env.AUTH_OWNER_EMAIL,
  };
  if (secret && settings.BETTER_AUTH_URL && settings.DATABASE_URL && settings.AUTH_OWNER_EMAIL) {
    checkExported(env, secret);
    settings.BETTER_AUTH_SECRET = await secret(env.BETTER_AUTH_SECRET);
  }
  return settings;
}

/**
 * On a terminal: checks the exported settings before any question, then asks for the others in this order:
 * BETTER_AUTH_URL, the database URL, the owner's email, BETTER_AUTH_SECRET. A `secret` callback (owner:reset) runs
 * before them.
 */
async function askSettings(
  prompts: ScriptPrompts,
  env: NodeJS.ProcessEnv,
  { owner, secret }: ScriptOptions,
  open: Connect,
) {
  const { ask, say } = prompts;
  checkExported(env, secret);
  const settings: NodeJS.ProcessEnv = {
    BETTER_AUTH_URL: env.BETTER_AUTH_URL,
    BETTER_AUTH_SECRET: secret ? parseSecret((await secret(env.BETTER_AUTH_SECRET)) ?? "") : env.BETTER_AUTH_SECRET,
    AUTH_OWNER_EMAIL: env.AUTH_OWNER_EMAIL,
  };
  if (!settings.BETTER_AUTH_URL) {
    settings.BETTER_AUTH_URL = (await ask(`BETTER_AUTH_URL (press Enter for ${DEFAULT_SITE}): `)) || DEFAULT_SITE;
    parseBaseUrl(settings.BETTER_AUTH_URL);
  }
  // One direct URL serves as both.
  settings.DATABASE_URL = await databaseUrlOf(env, prompts);
  if (!settings.AUTH_OWNER_EMAIL && owner === "ask") {
    settings.AUTH_OWNER_EMAIL = parseOwnerEmail(await ask("Owner email: "));
  }
  if (!settings.AUTH_OWNER_EMAIL) {
    const baseURL = parseBaseUrl(settings.BETTER_AUTH_URL as string);
    const databaseUrl = parseDatabaseUrl(settings.DATABASE_URL as string);
    // It only reads the owner's email, so its secret and owner email don't matter.
    const reader = { baseURL, databaseUrl, secret: makeSecret(), ownerEmail: "", trustedOrigins: [] };
    settings.AUTH_OWNER_EMAIL = await ownerEmailOf(createAuth(reader, open(databaseUrl).database, "script"));
    say(`Owner: ${settings.AUTH_OWNER_EMAIL}`);
  }
  if (!settings.BETTER_AUTH_SECRET) {
    settings.BETTER_AUTH_SECRET = (await ask(PASTE_SECRET, true)).trim();
  }
  return settings;
}

/**
 * owner:reset's BETTER_AUTH_SECRET: a new one, or for "no" the one the owner pastes, where Enter keeps the
 * shell's. Off a terminal, "no" takes the shell's without asking. `made` is whether it is a new one.
 */
export async function chooseResetSecret(prompts: ScriptPrompts, shell: string | undefined) {
  if (await wantsNewSecret(prompts)) {
    return { secret: makeSecret(), made: true };
  }
  if (!prompts.interactive) {
    return { secret: shell, made: false };
  }
  const pasted = (await prompts.ask(shell ? PASTE_OR_KEEP_SECRET : PASTE_SECRET, true)).trim();
  return { secret: pasted || shell, made: false };
}

/**
 * For a script's top level: a stop (a plain Error) prints its message alone, Ctrl-C prints "Stopped.", and
 * anything else prints with its stack; each exits 1.
 */
export function printStopsPlainly() {
  process.on("uncaughtException", (error) => {
    if (error.name === "AbortError") {
      console.error("Stopped.");
    } else if (Object.getPrototypeOf(error) === Error.prototype) {
      console.error(`Error: ${error.message}`);
    } else {
      console.error(error);
    }
    process.exit(1);
  });
}

/** Prints `uri` as a QR code, only on a terminal: piped or saved output gets the key and URI alone. */
export function showQr(uri: string, output: Writable & { isTTY?: boolean } = process.stdout) {
  if (output.isTTY) {
    output.write(`${renderTerminalQr(uri)}\n`);
  }
}

export const terminalPrompts: ScriptPrompts = {
  say: (text) => console.log(text),
  ask,
  askNewPassword,
  showQr,
  interactive: Boolean(process.stdin.isTTY),
};
