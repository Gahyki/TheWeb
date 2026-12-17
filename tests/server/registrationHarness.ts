import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import type { BetterAuthOptions } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { parseAuthConfig } from "../../server/authConfig.js";
import { createApp } from "../../server/app.js";
import type { SendAlert } from "../../server/authLog.js";
import { createAuth } from "../../server/betterAuth.js";
import {
  cancelInvite,
  createInvite,
  type InviteContext,
  inviteIdentifier,
  listInvites,
  newInviteToken,
  readInvite,
  serializeInvite,
} from "../../server/inviteStore.js";
import {
  INVITE_TTL_MS,
  type InviteRole,
  REGISTER_CHECK_PATH,
  REGISTER_FINISH_PATH,
  REGISTER_START_PATH,
  type RegisterFinishResponse,
  type RegisterStartResponse,
} from "../../server/registrationContract.js";
import type { GlobalBudget } from "../../server/signInBudget.js";
import { runInviteCommand } from "../../scripts/inviteCommand.js";
import { beginTotpEnrollment, createOwner, finishTotpEnrollment } from "../../scripts/ownerSetup.js";
import { startApiServer } from "../helpers/apiServer.js";
import { authEnv, cookieHeader, cookiesOf, ORIGIN, OWNER_EMAIL, OWNER_PASSWORD, totpCode } from "../helpers/authHarness.js";

export const MEMBER_EMAIL = "member@example.com";
export const MEMBER_PASSWORD = "a member's long passphrase";
// Tests register far more often than invited people would.
const PLENTY: GlobalBudget = { perMinute: 1_000_000, perHour: 1_000_000 };

/** A 6-digit code the key of `uri` refuses now: none of the three steps verify accepts. */
export function wrongCode(uri: string, at = Date.now()) {
  const accepted = new Set([-1, 0, 1].map((step) => totpCode(uri, at + step * 30_000)));
  for (let candidate = 0; ; candidate += 1) {
    const code = String(candidate).padStart(6, "0");
    if (!accepted.has(code)) {
      return code;
    }
  }
}

type Call = { model?: string; data?: Record<string, unknown>; where?: { field: string; value: unknown }[]; join?: Record<string, unknown> };
/** Runs every adapter call, `inTransaction` or not, through `around`; return `call()` to let it through. */
export type Around = (method: string, input: Call, call: () => Promise<unknown>, inTransaction: boolean) => Promise<unknown>;

/** A memory adapter whose calls, inside transactions too, go through `around`. */
export function interceptedMemory(db: Record<string, unknown[]>, around: Around): BetterAuthOptions["database"] {
  const memory = memoryAdapter(db);
  const wrap = <T extends object>(inner: T, inTransaction: boolean): T =>
    new Proxy(inner, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver);
        if (typeof value !== "function") {
          return value;
        }
        if (key === "transaction") {
          return (callback: (trx: object) => unknown) => value.call(target, (trx: object) => callback(wrap(trx, true)));
        }
        return (...args: unknown[]) => around(String(key), (args[0] ?? {}) as Call, () => value.apply(target, args), inTransaction);
      },
    });
  const adapter: typeof memory = (options) => wrap(memory(options), false);
  return adapter;
}

/**
 * A memory adapter with registration's faults, each read on every call: while `busy()`, another
 * request has used the invite first; while `failWrite()`, finish's last write fails.
 */
export const faultyMemory = (db: Record<string, unknown[]>, faults: { busy?: () => boolean; failWrite?: () => boolean }) =>
  interceptedMemory(db, (method, input, call, inTransaction) => {
    if (inTransaction && method === "consumeOne" && input.model === "verification" && faults.busy?.()) {
      return Promise.resolve(null);
    }
    // Registration writes the twoFactor row inside its transaction; the owner's set-up doesn't.
    if (inTransaction && method === "create" && input.model === "twoFactor" && faults.failWrite?.()) {
      return Promise.reject(new Error("Connection terminated unexpectedly"));
    }
    return call();
  });

type Init = { cookie?: string; ip?: string; origin?: string | null; userAgent?: string; contentType?: string };

/** The API with sign-in configured, built with its own budgets; the owner scripts' auth on the same database. */
export async function startRegistrationApi(
  database: BetterAuthOptions["database"],
  {
    env = authEnv(),
    registerBudget = PLENTY,
    signInBudget = PLENTY,
    sendAlert,
  }: { env?: NodeJS.ProcessEnv; registerBudget?: GlobalBudget; signInBudget?: GlobalBudget; sendAlert?: SendAlert } = {},
) {
  const settings = parseAuthConfig(env);
  assert.ok("config" in settings, "Test auth settings are invalid.");
  const { config } = settings;
  const scriptAuth = createAuth(config, database, "script");
  const context = await scriptAuth.$context;
  const api = await startApiServer(createApp({ env, authDatabase: database, signInBudget, registerBudget, sendAlert }));
  let ipCounter = 0;

  /** POST to /api/auth from the site's origin, like the browser; a fresh client IP unless one is given. */
  const post = (path: string, body: unknown, init: Init = {}) => {
    ipCounter += 1;
    const origin = init.origin === undefined ? ORIGIN : init.origin;
    return fetch(`${api.baseUrl}/api/auth${path}`, {
      method: "POST",
      headers: {
        "content-type": init.contentType ?? "application/json",
        "x-forwarded-for": init.ip ?? `198.51.100.${ipCounter % 250}`,
        ...(origin === null ? {} : { origin }),
        ...(init.cookie ? { cookie: init.cookie } : {}),
        ...(init.userAgent ? { "user-agent": init.userAgent } : {}),
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  };
  const check = (token: unknown, init?: Init) => post(REGISTER_CHECK_PATH, { token }, init);
  const start = (token: unknown, init?: Init) => post(REGISTER_START_PATH, { token }, init);
  const finish = (token: unknown, password: unknown, code: unknown, init?: Init) =>
    post(REGISTER_FINISH_PATH, { token, password, code }, init);
  const me = (cookie?: string) => fetch(`${api.baseUrl}/api/me`, { headers: cookie ? { cookie } : {} });

  /** Opens an invite the way npm run owner:invite does. */
  const invite = (email = MEMBER_EMAIL, role?: InviteRole) => createInvite(context, config.ownerEmail, email, role);

  /** An open invite row that createInvite would refuse to write, e.g. for the owner's email. */
  const plantInvite = async (email: string) => {
    const token = newInviteToken();
    const now = Date.now();
    await context.internalAdapter.createVerificationValue({
      identifier: inviteIdentifier(token),
      value: serializeInvite({ kind: "invite", email, role: "member", createdAt: now, wrongCodes: 0 }),
      expiresAt: new Date(now + INVITE_TTL_MS),
    });
    return token;
  };

  /** Starts the setup and returns its otpauth:// URI. */
  const startSetup = async (token: string) => {
    const response = await start(token);
    assert.equal(response.status, 200);
    return ((await response.json()) as RegisterStartResponse).totpURI;
  };

  /** The whole flow for a fresh invite; returns what the member keeps. */
  const register = async (email = MEMBER_EMAIL, password = MEMBER_PASSWORD, role?: InviteRole) => {
    const { token } = await invite(email, role);
    const totpURI = await startSetup(token);
    const response = await finish(token, password, totpCode(totpURI));
    assert.equal(response.status, 200);
    const { backupCodes } = (await response.json()) as RegisterFinishResponse;
    return { token, totpURI, backupCodes, email, password };
  };

  /** Password step, then the second factor: returns the final response and its cookies. */
  const signIn = async (email: string, password: string, secondFactor: { path: string; code: string }, init: Init = {}) => {
    const first = await post("/sign-in/email", { email, password }, init);
    const second = await post(secondFactor.path, { code: secondFactor.code }, { ...init, cookie: cookieHeader(cookiesOf(first)) });
    return { first, second, cookies: cookiesOf(second), cookie: cookieHeader(cookiesOf(second)) };
  };

  /** Creates the owner and sets up TOTP the way owner:create does. */
  const setUpOwner = async () => {
    await createOwner(scriptAuth, OWNER_EMAIL, OWNER_PASSWORD);
    const enrollment = await beginTotpEnrollment(scriptAuth, OWNER_EMAIL, OWNER_PASSWORD);
    await finishTotpEnrollment(scriptAuth, enrollment, () => totpCode(enrollment.totpURI));
    return enrollment;
  };

  return { api, config, scriptAuth, context, post, check, start, finish, me, invite, plantInvite, startSetup, register, signIn, setUpOwner };
}

export type RegistrationApi = Awaited<ReturnType<typeof startRegistrationApi>>;

/** POST with headers fetch won't send as given, e.g. Sec-Fetch-Mode: navigate. */
export function rawPost(baseUrl: string, path: string, headers: Record<string, string>, body: string) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const sent = httpRequest(`${baseUrl}${path}`, { method: "POST", headers: { ...headers, "content-length": Buffer.byteLength(body) } }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        text += chunk;
      });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body: text }));
    });
    sent.on("error", reject);
    sent.end(body);
  });
}

/** `context`, but `request` runs right after its list of open invites, as if it landed in the middle of a cancel; once, or `every` time. */
export function listThen(context: InviteContext, request: () => Promise<unknown>, every = false): InviteContext {
  let pending = true;
  const findMany: InviteContext["adapter"]["findMany"] = async (input) => {
    const found = await context.adapter.findMany<never>(input);
    if (pending) {
      pending = every;
      await request();
    }
    return found;
  };
  return { internalAdapter: context.internalAdapter, adapter: { ...context.adapter, findMany } };
}

/** "200", or the refusal's code. */
export const codeOf = async (response: Response) => (response.status === 200 ? "200" : (await response.json()).code);

/** Cancel and replace end the link, and say so only when they did, while a start or a finish lands mid-cancel. */
export async function checkCancelWhileInUse(harness: RegistrationApi) {
  const { context, config } = harness;
  const open = async (email: string) => (await listInvites(context)).filter((invite) => invite.email === email).length;

  const started = await harness.invite("start-mid-cancel@example.com");
  const startMidCancel = listThen(context, async () => assert.equal(await codeOf(await harness.start(started.token)), "200"));
  assert.equal((await cancelInvite(startMidCancel, started.email)).cancelled, 1);
  assert.equal(await readInvite(context, started.token), null);
  assert.equal(await codeOf(await harness.check(started.token)), "INVALID_INVITE");

  const wrong = await harness.invite("wrong-mid-cancel@example.com");
  const wrongURI = await harness.startSetup(wrong.token);
  const wrongMidCancel = listThen(context, async () =>
    assert.equal(await codeOf(await harness.finish(wrong.token, MEMBER_PASSWORD, wrongCode(wrongURI))), "INVALID_SETUP_CODE"),
  );
  assert.equal((await cancelInvite(wrongMidCancel, wrong.email)).cancelled, 1);
  assert.equal(await codeOf(await harness.finish(wrong.token, MEMBER_PASSWORD, totpCode(wrongURI))), "INVALID_INVITE");

  const replaced = await harness.invite("start-mid-replace@example.com");
  const startMidReplace = listThen(context, async () => assert.equal(await codeOf(await harness.start(replaced.token)), "200"));
  const replacement = await createInvite(startMidReplace, config.ownerEmail, replaced.email);
  assert.equal(replacement.replaced, true);
  assert.equal(await readInvite(context, replaced.token), null);
  assert.ok(await readInvite(context, replacement.token));
  assert.equal(await open(replaced.email), 1);

  // A finish that wins leaves nothing to cancel, and the command says so.
  const finished = await harness.invite("finish-mid-cancel@example.com");
  const finishedURI = await harness.startSetup(finished.token);
  const finishMidCancel = listThen(context, async () =>
    assert.equal(await codeOf(await harness.finish(finished.token, MEMBER_PASSWORD, totpCode(finishedURI))), "200"),
  );
  const said: string[] = [];
  const code = await runInviteCommand(["cancel", finished.email], { context: finishMidCancel, config, say: (text) => said.push(text) });
  assert.deepEqual([code, said], [1, [`No open invite for ${finished.email}.`]]);

  // Nor does one that wins a replace: the email now has an account, so no new link is made.
  const raced = await harness.invite("finish-mid-replace@example.com");
  const racedURI = await harness.startSetup(raced.token);
  const finishMidReplace = listThen(context, async () =>
    assert.equal(await codeOf(await harness.finish(raced.token, MEMBER_PASSWORD, totpCode(racedURI))), "200"),
  );
  await assert.rejects(createInvite(finishMidReplace, config.ownerEmail, raced.email), {
    message: `An account already exists for ${raced.email}. To make it a member account, run npm run owner:role ${raced.email} member.`,
  });
  assert.equal(await open(raced.email), 0);

  // A link in use through every round makes cancel fail and say so, not claim it worked.
  const busy = await harness.invite("busy-mid-cancel@example.com");
  const startEveryList = listThen(context, () => harness.start(busy.token), true);
  await assert.rejects(cancelInvite(startEveryList, busy.email), {
    message: `The invite for ${busy.email} is in use right now; run the command again.`,
  });
  assert.equal(await open(busy.email), 1);
  assert.equal((await cancelInvite(context, busy.email)).cancelled, 1);
}
