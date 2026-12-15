import { createHmac, randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import type { RequestListener } from "node:http";
import type { BetterAuthOptions } from "better-auth";
import { parseAuthConfig } from "../server/authConfig.js";
import { createApp } from "../server/app.js";
import type { SendAlert } from "../server/authLog.js";
import { createAuth, createPool } from "../server/betterAuth.js";
import { createInvite } from "../server/inviteStore.js";
import { REGISTER_FINISH_PATH, REGISTER_START_PATH, type RegisterStartResponse } from "../server/registrationContract.js";
import { type GlobalBudget, HOUR } from "../server/signInBudget.js";
import { beginTotpEnrollment, createOwner, finishTotpEnrollment } from "../scripts/ownerSetup.js";
import { serveAt, startApiServer } from "./apiServer.js";

export const ORIGIN = "http://localhost:5173";
export const OWNER_EMAIL = "owner@example.com";
export const OWNER_PASSWORD = "correct horse battery staple";
export const NEW_PASSWORD = "a different long passphrase";

export function authEnv(): NodeJS.ProcessEnv {
  return {
    APP_ORIGIN: ORIGIN,
    BETTER_AUTH_URL: ORIGIN,
    BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
    DATABASE_URL: "postgres://unused@127.0.0.1:5432/unused",
    AUTH_OWNER_EMAIL: OWNER_EMAIL,
  };
}

/** db/migrations/*.sql in name order, as scripts/db-migrate.ts applies them. */
export async function migrationFiles() {
  const directory = new URL("../db/migrations/", import.meta.url);
  const names = (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort();
  return Promise.all(names.map(async (name) => ({ name, sql: await readFile(new URL(name, directory), "utf8") })));
}

/** The SQL of each migration, in order. */
export const migrations = async () => (await migrationFiles()).map((file) => file.sql);

/** The middle of the current clock hour, for a frozen clock that keys rows by the hour. */
export const midHour = () => (Math.floor(Date.now() / HOUR) + 0.5) * HOUR;

/** RFC 6238 code for an otpauth:// URI, as an authenticator app would compute it. */
export function totpCode(uri: string, at = Date.now()) {
  const secret = new URL(uri).searchParams.get("secret") ?? "";
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const char of secret.replace(/=+$/, "").toUpperCase()) {
    bits += alphabet.indexOf(char).toString(2).padStart(5, "0");
  }
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => Number.parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 1000 / 30)));
  const digest = createHmac("sha1", key).update(counter).digest();
  const offset = digest[digest.length - 1] & 0xf;
  return ((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).toString().padStart(6, "0");
}

/** name=value pairs from Set-Cookie, skipping cookies being cleared. */
export function cookiesOf(source: Response | Headers) {
  const headers = source instanceof Headers ? source : source.headers;
  return new Map(
    headers
      .getSetCookie()
      .map((cookie) => cookie.split(";")[0].split("="))
      .filter(([, value]) => value !== "")
      .map(([name, ...value]) => [name, value.join("=")]),
  );
}

export const cookieHeader = (cookies: Map<string, string>) =>
  [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");

// Tests sign in far more often than the owner would.
const TEST_BUDGET: GlobalBudget = { perMinute: 1_000_000, perHour: 1_000_000 };

export async function startAuthApi(
  database: BetterAuthOptions["database"],
  env = authEnv(),
  signInBudget = TEST_BUDGET,
  sendAlert?: SendAlert,
) {
  const settings = parseAuthConfig(env, [ORIGIN]);
  if (!("config" in settings)) {
    throw new Error("Test auth settings are invalid.");
  }
  const scriptAuth = createAuth(settings.config, database, "script");
  const api = await startApiServer(createApp({ env, authDatabase: database, signInBudget, sendAlert }));
  let ipCounter = 0;

  /** POST to /api/auth from the site's origin, like the browser; a fresh client IP unless one is given. */
  const post = (path: string, body: unknown, init: { cookie?: string; ip?: string; origin?: string; userAgent?: string } = {}) => {
    ipCounter += 1;
    return fetch(`${api.baseUrl}/api/auth${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": init.ip ?? `198.51.100.${ipCounter % 250}`,
        origin: init.origin ?? ORIGIN,
        ...(init.cookie ? { cookie: init.cookie } : {}),
        ...(init.userAgent ? { "user-agent": init.userAgent } : {}),
      },
      body: JSON.stringify(body),
    });
  };

  const me = (cookie?: string) =>
    fetch(`${api.baseUrl}/api/me`, { headers: cookie ? { cookie } : {} });

  /** Sets up TOTP for the owner the way the owner scripts do, with the app's code. */
  const enrollOwner = async (password = OWNER_PASSWORD) => {
    const enrollment = await beginTotpEnrollment(scriptAuth, OWNER_EMAIL, password);
    await finishTotpEnrollment(scriptAuth, enrollment, () => totpCode(enrollment.totpURI));
    return enrollment;
  };

  /** Creates the owner and sets up TOTP the way scripts/create-owner.ts does. */
  const setUpOwner = async () => {
    await createOwner(scriptAuth, OWNER_EMAIL, OWNER_PASSWORD);
    return enrollOwner();
  };

  /** Password step, then the second factor: returns the final response and cookies. */
  const signIn = async (secondFactor: { path: string; code: string }, passwordStep: Record<string, unknown> = {}) => {
    const first = await post("/sign-in/email", { email: OWNER_EMAIL, password: OWNER_PASSWORD, ...passwordStep });
    const pending = cookiesOf(first);
    const second = await post(secondFactor.path, { code: secondFactor.code }, { cookie: cookieHeader(pending) });
    return { first, second, cookies: cookiesOf(second) };
  };

  /** Invites `email` and registers it through this API, as the invitee's browser does; this API's secret encrypts its TOTP secret. */
  const registerMember = async (email: string, password: string) => {
    const { token } = await createInvite(await scriptAuth.$context, settings.config.ownerEmail, email);
    const { totpURI } = (await (await post(REGISTER_START_PATH, { token })).json()) as RegisterStartResponse;
    const finished = await post(REGISTER_FINISH_PATH, { token, password, code: totpCode(totpURI) });
    if (finished.status !== 200) {
      throw new Error(`Registration answered ${finished.status}.`);
    }
    return { email, password, totpURI };
  };

  return { api, config: settings.config, scriptAuth, post, me, enrollOwner, setUpOwner, signIn, registerMember };
}

/**
 * The API as production runs it, with BETTER_AUTH_URL at its own address:
 * what the owner scripts' live check signs in to. `env` overrides authEnv().
 * `redeploy` serves it again at the same address with `changes` on top of `env`.
 */
export async function startLiveSite(
  database: BetterAuthOptions["database"],
  env: NodeJS.ProcessEnv = {},
  { signInBudget = TEST_BUDGET, sendAlert }: { signInBudget?: GlobalBudget; sendAlert?: SendAlert } = {},
) {
  let baseUrl = "";
  const deploy = (settings: NodeJS.ProcessEnv) =>
    createApp({ env: { ...authEnv(), BETTER_AUTH_URL: baseUrl, ...settings }, authDatabase: database, signInBudget, sendAlert });
  let app: RequestListener = () => {};
  const site = await serveAt((url) => {
    baseUrl = url;
    app = deploy(env);
    return (request, response) => app(request, response);
  });
  const redeploy = (changes: NodeJS.ProcessEnv) => {
    app = deploy({ ...env, ...changes });
  };
  return { ...site, redeploy };
}

/**
 * Prompts that answer like the owner: `password`, a code for the key shown, or
 * what a "Type ..." question asks for (the host, the email, deployed). `log`
 * keeps what was said and asked.
 */
export function ownerAnswers(password: string) {
  const log: string[] = [];
  return {
    log,
    say: (text: string) => {
      log.push(text);
    },
    ask: async (question: string, hidden = false) => {
      log.push(`${hidden ? "hidden" : "ask"}: ${question}`);
      const typed = question.match(/^Type (\S+) (?:to send them there|to delete the account|once the deployment)/)?.[1];
      if (typed) {
        return typed;
      }
      return /code/.test(question) ? totpCode(log.join("\n").match(/URI: (\S+)/)?.[1] ?? "") : password;
    },
    askNewPassword: async (label: string) => {
      log.push(`new: ${label}`);
      return password;
    },
  };
}

/** Answers for resetOwner's prompts; `said` and `asked` keep what it prints and asks. */
export function resetPrompts(
  newPassword: () => Promise<string>,
  answer = async (_question: string) => OWNER_EMAIL,
) {
  const said: string[] = [];
  const asked: string[] = [];
  const say = (text: string) => {
    said.push(text);
  };
  const ask = (question: string) => {
    asked.push(question);
    return answer(question);
  };
  return { said, asked, say, ask, askNewPassword: newPassword };
}

/** The sign-in record a resetOwner message prints under its first line. */
export const printedRecord = (text = "") => JSON.parse(text.slice(text.indexOf("\n") + 1));

export const emptyMemoryDb = () => ({
  user: [],
  session: [],
  account: [],
  verification: [],
  twoFactor: [],
  rateLimit: [],
  authEvent: [],
});

/** A pg pool on a closed port that counts connection attempts; each attempt fails at once. */
export function closedPool() {
  const pool = createPool("postgres://unused@127.0.0.1:1/unused");
  let connects = 0;
  const connect = pool.connect.bind(pool) as (...args: unknown[]) => unknown;
  pool.connect = ((...args: unknown[]) => {
    connects += 1;
    return connect(...args);
  }) as typeof pool.connect;
  return { pool, connects: () => connects };
}
