import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";
import { after, before, describe, type TestContext, test } from "node:test";
import { memoryAdapter } from "better-auth/adapters/memory";
import { UNREADABLE_TOTP_SECRET } from "../server/authLog.js";
import { createAuth } from "../server/betterAuth.js";
import { readTotpSecret } from "../server/totpSecret.js";
import { checkLiveSignIn, LiveCheckError, type LiveCheckOptions, reportLiveCheck } from "../scripts/liveCheck.js";
import {
  beginTotpEnrollment,
  checkOwner,
  createOwner,
  createOwnerIfMissing,
  finishSetup,
  resetOwner,
} from "../scripts/ownerSetup.js";
import { serveAt } from "./apiServer.js";
import {
  emptyMemoryDb,
  NEW_PASSWORD,
  OWNER_EMAIL,
  OWNER_PASSWORD,
  ownerAnswers,
  resetPrompts,
  startAuthApi,
  startLiveSite,
  totpCode,
} from "./authHarness.js";

const STEP = 30_000;
let clients = 0;

/**
 * fetch that records each request as "METHOD path status" in `sent`, and the
 * codes sent in `codes`. Each request comes from a new client IP, so Better
 * Auth's per-IP limits don't add up across tests; `answer` can stand in for the site.
 */
function client({ newIp = true, answer }: { newIp?: boolean; answer?: (path: string) => Response | undefined } = {}) {
  const sent: string[] = [];
  const codes: string[] = [];
  const send: typeof fetch = async (input, init) => {
    clients += 1;
    const headers = new Headers(init?.headers);
    if (newIp) {
      headers.set("x-forwarded-for", `203.0.113.${clients % 250}`);
    }
    const path = new URL(String(input)).pathname;
    const code = JSON.parse(String(init?.body ?? "{}")).code;
    if (typeof code === "string") {
      codes.push(code);
    }
    const response = answer?.(path) ?? (await fetch(input, { ...init, headers }));
    sent.push(`${init?.method} ${path} ${response.status}`);
    return response;
  };
  return { sent, codes, fetch: send };
}

/** The middle of the current code step, frozen; `sleep` moves the frozen clock on. */
function frozenClock(t: TestContext) {
  const now = (Math.floor(Date.now() / STEP) + 0.5) * STEP;
  t.mock.timers.enable({ apis: ["Date"], now });
  const slept: number[] = [];
  const sleep = async (ms: number) => {
    slept.push(ms);
    t.mock.timers.tick(ms);
  };
  return { now, slept, sleep };
}

const signedIn = [
  "POST /api/auth/sign-in/email 200",
  "POST /api/auth/two-factor/verify-totp 200",
  "GET /api/me 200",
  "POST /api/auth/sign-out 200",
];

describe("the live check", () => {
  const db = emptyMemoryDb();
  /** The owner's terminal: its settings and the scripts' auth. */
  let terminal: Awaited<ReturnType<typeof startAuthApi>>;
  let secret: string;

  before(async () => {
    terminal = await startAuthApi(memoryAdapter(db));
    const { userId } = await terminal.setUpOwner();
    secret = (await readTotpSecret(await terminal.scriptAuth.$context, userId))?.secret ?? "";
  });
  after(() => terminal.api.close());

  /** A site with the terminal's secret on this database, unless `env` says otherwise. */
  const site = async (t: TestContext, env: NodeJS.ProcessEnv = {}, options: Parameters<typeof startLiveSite>[2] = {}) => {
    const started = await startLiveSite(memoryAdapter(db), { BETTER_AUTH_SECRET: terminal.config.secret, ...env }, options);
    t.after(() => started.close());
    return started.baseUrl;
  };

  /** Runs the check from the terminal against `url`: the problem it reports, or undefined. */
  const check = async (url: string, options: LiveCheckOptions = {}) => {
    try {
      await checkLiveSignIn({ ...terminal.config, baseURL: url }, OWNER_PASSWORD, secret, options);
      return undefined;
    } catch (error) {
      if (!(error instanceof LiveCheckError)) {
        throw error;
      }
      for (const kept of [OWNER_PASSWORD, secret, terminal.config.secret]) {
        assert.ok(!error.message.includes(kept), "the message carries no secret");
      }
      return error.message;
    }
  };

  test("signs in as the browser does, reaches /api/me, and leaves no session", async (t) => {
    const alerts: string[] = [];
    const url = await site(t, {}, { sendAlert: async (subject) => void alerts.push(subject) });
    // Node's own fetch, Sec-Fetch headers and all, so Better Auth checks the Origin.
    const { sent, fetch } = client({ newIp: false });
    // false: no code was refused first.
    assert.equal(await checkLiveSignIn({ ...terminal.config, baseURL: url }, OWNER_PASSWORD, secret, { fetch }), false);
    assert.deepEqual(sent, signedIn);
    assert.equal(db.session.length, 0);
    assert.deepEqual(alerts, ["Owner sign-in"]);
  });

  test("production with another BETTER_AUTH_SECRET: says to copy this terminal's into Vercel", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const url = await site(t, { BETTER_AUTH_SECRET: randomBytes(32).toString("hex") });
    const { sent, fetch } = client();
    const problem = await check(url, { fetch });
    assert.match(
      problem ?? "",
      /^Production couldn't check the code\. Most likely its BETTER_AUTH_SECRET isn't this terminal's.*copy this terminal's BETTER_AUTH_SECRET into Vercel exactly \(Production\), redeploy, then run npm run owner:check\. If Vercel's value must stay, put it in this terminal instead and run npm run owner:reset; type rotated when it asks\. Either way, keep the value you choose in your password manager too, so only one secret exists\.$/,
    );
    assert.deepEqual(sent, signedIn.slice(0, 1).concat("POST /api/auth/two-factor/verify-totp 500"));
    // The site said why in its logs.
    assert.equal(errors.mock.calls.filter((call) => call.arguments[0] === UNREADABLE_TOTP_SECRET).length, 1);
    assert.equal(db.session.length, 0);
  });

  test("production on another database: says DATABASE_URL must be this database", async (t) => {
    const other = await startLiveSite(memoryAdapter(emptyMemoryDb()), { BETTER_AUTH_SECRET: terminal.config.secret });
    t.after(() => other.close());
    assert.equal(
      await check(other.baseUrl, client()),
      "Production refused the password for owner@example.com, though this database accepts it." +
        " Vercel's DATABASE_URL must point at the same database as DATABASE_URL_UNPOOLED here." +
        " Fix Vercel's, redeploy, then run npm run owner:check.",
    );
  });

  test("production with another AUTH_OWNER_EMAIL: names this account's email, and still signs out", async (t) => {
    t.mock.method(console, "warn", () => {});
    const url = await site(t, { AUTH_OWNER_EMAIL: "someone@example.com" });
    const { sent, fetch } = client();
    assert.equal(
      await check(url, { fetch }),
      "Production signed in, but /api/me refused the account: Vercel's AUTH_OWNER_EMAIL isn't owner@example.com," +
        " this account's email (and AUTH_OWNER_EMAIL here). Set Vercel's to owner@example.com, redeploy, then run npm run owner:check.",
    );
    assert.deepEqual(sent, [...signedIn.slice(0, 2), "GET /api/me 403", signedIn[3]]);
    assert.equal(db.session.length, 0);
  });

  test("production with another BETTER_AUTH_URL: says it must be this terminal's", async (t) => {
    t.mock.method(console, "error", () => {});
    const url = await site(t, { BETTER_AUTH_URL: "https://www.example.com" });
    assert.equal(
      await check(url, client()),
      `Production refused requests from ${url}. Vercel's BETTER_AUTH_URL must be ${url}, the same as here.` +
        " Fix the wrong one (redeploy if it is Vercel's), then run npm run owner:check.",
    );
  });

  test("production whose database has no TOTP row for the account: says DATABASE_URL must be this database", async (t) => {
    const rows = db.twoFactor.splice(0);
    t.after(() => void db.twoFactor.push(...rows));
    assert.equal(
      await check(await site(t), client()),
      "Production's database has no TOTP set up for this account. Vercel's DATABASE_URL must point at the same database" +
        " as DATABASE_URL_UNPOOLED here. Fix Vercel's, redeploy, then run npm run owner:check.",
    );
  });

  test("production without the settings: says to set them in Vercel and redeploy", async (t) => {
    const unset = { BETTER_AUTH_URL: "", BETTER_AUTH_SECRET: "", DATABASE_URL: "", AUTH_OWNER_EMAIL: "" };
    assert.match(
      (await check(await site(t, unset), client())) ?? "",
      /^Production isn't running with these settings: it answers "Sign-in is not configured\."\. Set BETTER_AUTH_URL, BETTER_AUTH_SECRET, DATABASE_URL and AUTH_OWNER_EMAIL in Vercel \(Production\), redeploy, then run npm run owner:check\./,
    );
  });

  test("a site it can't reach, or one that redirects: says so, and doesn't follow", async (t) => {
    const gone = await serveAt(() => () => {});
    await gone.close();
    assert.equal(
      await check(gone.baseUrl),
      `Can't reach ${gone.baseUrl} (ECONNREFUSED). Check BETTER_AUTH_URL here and that the site is up, then run npm run owner:check.`,
    );
    // Followed, the redirect would fail to connect and say so instead.
    const bare = await serveAt(() => (_request, response) => {
      response.writeHead(308, { location: `${gone.baseUrl}/api/auth/sign-in/email` }).end();
    });
    t.after(() => bare.close());
    assert.equal(
      await check(bare.baseUrl),
      `${bare.baseUrl} redirects to ${gone.baseUrl}. Set BETTER_AUTH_URL to the address the site answers at, here and in Vercel` +
        " (redeploy if you change Vercel's), then run npm run owner:check.",
    );
  });

  test("a site on an older version, or one that doesn't answer: says so", { timeout: 10_000 }, async (t) => {
    const old = await serveAt(() => (_request, response) => void response.writeHead(404).end());
    t.after(() => old.close());
    assert.equal(
      await check(old.baseUrl),
      `${old.baseUrl} answered 404 for sign-in, so production doesn't run this version of the site. Deploy it, then run npm run owner:check.`,
    );
    const waiting: ServerResponse[] = [];
    const silent = await serveAt(() => (_request, response) => void waiting.push(response));
    t.after(() => {
      for (const response of waiting) {
        response.destroy();
      }
      return silent.close();
    });
    assert.equal(
      await check(silent.baseUrl, { answerWait: 100 }),
      `Can't reach ${silent.baseUrl} (no answer in 0.1 s). Check BETTER_AUTH_URL here and that the site is up, then run npm run owner:check.`,
    );
  });

  test("an /api/me it can't reach: says so, and still signs out", async (t) => {
    const url = await site(t);
    const dropped = client({
      answer: (path) => {
        if (path === "/api/me") {
          throw new TypeError("fetch failed", { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) });
        }
      },
    });
    assert.equal(
      await check(url, dropped),
      `Can't reach ${url} (ECONNRESET). Check BETTER_AUTH_URL here and that the site is up, then run npm run owner:check.`,
    );
    assert.deepEqual(dropped.sent, [...signedIn.slice(0, 2), signedIn[3]]);
    assert.equal(db.session.length, 0);
  });

  test("a refused code is tried once more with the next step's code", async (t) => {
    const url = await site(t);
    const clock = frozenClock(t);
    const { sent, codes, fetch } = client();
    // 50 s behind: production refuses this step's code, but takes the next one's.
    const behind = () => Date.now() - 50_000;
    const said: string[] = [];
    const config = { ...terminal.config, baseURL: url };
    assert.equal(await reportLiveCheck(config, OWNER_PASSWORD, secret, (text) => void said.push(text), { fetch, now: behind, sleep: clock.sleep }), true);
    assert.deepEqual(said.slice(-2), [
      "Production signed in with the password and a TOTP code, then signed out again.",
      'It refused the first code and took the next one. If alerts are set up, the "Wrong sign-in code" email that follows came from this check.',
    ]);
    assert.deepEqual(sent, [signedIn[0], "POST /api/auth/two-factor/verify-totp 401", ...signedIn.slice(1)]);
    assert.deepEqual(clock.slept, [5_000]);
    assert.notEqual(codes[0], codes[1]);
  });

  test("two refused codes: says to check the clock", async (t) => {
    const url = await site(t);
    const clock = frozenClock(t);
    const { sent, fetch } = client();
    const problem = await check(url, { fetch, now: () => Date.now() - 70_000, sleep: clock.sleep });
    assert.match(
      problem ?? "",
      /^Production refused two TOTP codes in a row\. Check this computer's clock.* Both codes count toward the lock: 10 wrong codes in a row lock the code step for 15 minutes\. If alerts are set up, the "Wrong sign-in code" email that follows came from this check\.$/,
    );
    assert.deepEqual(sent.slice(1), ["POST /api/auth/two-factor/verify-totp 401", "POST /api/auth/two-factor/verify-totp 401"]);
    const [twoFactor] = db.twoFactor as unknown as { failedVerificationCount: number }[];
    assert.equal(twoFactor.failedVerificationCount, 2);
  });

  test("a locked code step: says to wait, and that owner:check's own codes count", async (t) => {
    const [twoFactor] = db.twoFactor as unknown as { lockedUntil: Date | null }[];
    twoFactor.lockedUntil = new Date(Date.now() + 15 * 60_000);
    t.after(() => {
      twoFactor.lockedUntil = null;
    });
    assert.equal(
      await check(await site(t), client()),
      "Production locked the code step after 10 wrong codes. Wait 15 minutes, then run npm run owner:check." +
        " If neither you nor owner:check sent those codes, follow Recovery in docs/owner-sign-in.md.",
    );
  });

  test("a code step that is rate limited: says how long to wait", async (t) => {
    const url = await site(t);
    // Better Auth's own 429 for the code step, whose 3 per 10 s per IP the check alone doesn't reach.
    const limited = client({
      answer: (path) =>
        path.endsWith("/verify-totp")
          ? Response.json({ message: "Too many requests. Please try again later." }, { status: 429, headers: { "x-retry-after": "7" } })
          : undefined,
    });
    assert.equal(await check(url, limited), "Production is limiting code checks right now. Wait 7 s, then run npm run owner:check.");
  });

  test("a sign-in budget refusal: says how long to wait", async (t) => {
    const url = await site(t, {}, { signInBudget: { perMinute: 0, perHour: 0 } });
    assert.match((await check(url, client())) ?? "", /^Production is limiting sign-ins right now\. Wait \d+ s, then run npm run owner:check\.$/);
  });

  test("a sign-out that fails: says to sign out everywhere", async (t) => {
    const url = await site(t);
    const refuse = client({ answer: (path) => (path.endsWith("/sign-out") ? new Response(null, { status: 503 }) : undefined) });
    assert.equal(await check(url, refuse), "The check couldn't sign its own session out: run npm run owner:sign-out.");
    assert.equal(db.session.length, 1);
    db.session.length = 0;
  });

  test("production that signs in with the password alone: says its database differs, and signs out", async (t) => {
    const noTotp = emptyMemoryDb();
    await createOwner(createAuth(terminal.config, memoryAdapter(noTotp), "script"), OWNER_EMAIL, OWNER_PASSWORD);
    const other = await startLiveSite(memoryAdapter(noTotp), { BETTER_AUTH_SECRET: terminal.config.secret });
    t.after(() => other.close());
    const { sent, fetch } = client();
    assert.match(
      (await check(other.baseUrl, { fetch })) ?? "",
      /^Production signed in with the password alone, so this account has no TOTP in its database\. Vercel's DATABASE_URL/,
    );
    assert.deepEqual(sent, [signedIn[0], signedIn[3]]);
    assert.equal(noTotp.session.length, 0);
  });
});

describe("owner:create, owner:reset and owner:check, against production", () => {
  const db = emptyMemoryDb();
  let terminal: Awaited<ReturnType<typeof startAuthApi>>;
  before(async () => {
    terminal = await startAuthApi(memoryAdapter(db));
  });
  after(() => terminal.api.close());

  const site = async (t: TestContext, secret = terminal.config.secret) => {
    const started = await startLiveSite(memoryAdapter(db), { BETTER_AUTH_SECRET: secret });
    t.after(() => started.close());
    return { ...terminal.config, baseURL: started.baseUrl };
  };
  /** Where the printed backup codes end in a prompts log. */
  const backupCodesEnd = (log: string[]) => log.length - 1 - [...log].reverse().findIndex((line) => /^ {2}\w{5}-\w{5}$/.test(line));

  test("owner:create checks production after the backup codes, with a code from a later step than setup's", async (t) => {
    const config = await site(t);
    const clock = frozenClock(t);
    const prompts = ownerAnswers(OWNER_PASSWORD);
    const { sent, codes, fetch } = client();
    const password = await createOwnerIfMissing(terminal.scriptAuth, OWNER_EMAIL, prompts);
    assert.equal(await finishSetup(terminal.scriptAuth, config, password, prompts, { fetch, sleep: clock.sleep }), true);
    assert.deepEqual(sent, signedIn);
    const checking = prompts.log.findIndex((line) => line.startsWith("\nChecking that"));
    assert.ok(backupCodesEnd(prompts.log) > 0 && checking === backupCodesEnd(prompts.log) + 1);
    assert.equal(prompts.log.at(-1), "Production signed in with the password and a TOTP code, then signed out again.");
    // Setup used this step's code; the check waits for the next step, so a refusal of reused codes can't stop it.
    const uri = prompts.log.join("\n").match(/URI: (\S+)/)?.[1] ?? "";
    assert.deepEqual(clock.slept, [STEP / 2]);
    assert.deepEqual(codes, [totpCode(uri, clock.now + STEP)]);
    assert.notEqual(codes[0], totpCode(uri, clock.now));
  });

  test("owner:reset that production can't use fails after the backup codes, which work once production has this secret", async (t) => {
    const config = await site(t, randomBytes(32).toString("hex"));
    const clock = frozenClock(t);
    t.mock.method(console, "error", () => {});
    const password = await resetOwner(terminal.scriptAuth, terminal.config, resetPrompts(async () => NEW_PASSWORD));
    const prompts = ownerAnswers(password);
    assert.equal(await finishSetup(terminal.scriptAuth, config, password, prompts, { ...client(), sleep: clock.sleep }), false);
    const checking = prompts.log.findIndex((line) => line.startsWith("\nChecking that"));
    assert.equal(checking, backupCodesEnd(prompts.log) + 1);
    assert.match(prompts.log[checking + 1] ?? "", /^\nThe check failed\. Production couldn't check the code\./);
    assert.deepEqual(prompts.log.slice(checking + 2), [
      "Setup itself finished, so keep the backup codes above. Only production can't use it yet.",
    ]);
    // The terminal's own API stands in for production after the secret is copied there.
    const backupCode = prompts.log[backupCodesEnd(prompts.log)]?.trim() ?? "";
    const { second } = await terminal.signIn({ path: "/two-factor/verify-backup-code", code: backupCode }, { password });
    assert.equal(second.status, 200);
  });

  test("owner:check signs in with the password and the TOTP secret this terminal reads", async (t) => {
    const config = await site(t);
    const prompts = ownerAnswers(NEW_PASSWORD);
    const { sent, fetch } = client();
    assert.equal(await checkOwner(terminal.scriptAuth, config, prompts, { fetch }), true);
    assert.equal(prompts.log[0], "hidden: Password for owner@example.com: ");
    assert.deepEqual(sent, signedIn);
  });

  test("owner:check stops before production on a wrong password, or a secret that can't read the TOTP secret", async (t) => {
    const config = await site(t);
    const { sent, fetch } = client();
    const typo = ownerAnswers("not the password at all");
    await assert.rejects(checkOwner(terminal.scriptAuth, config, typo, { fetch }), {
      message: "That isn't the password for owner@example.com.",
    });

    const otherSecret = createAuth({ ...terminal.config, secret: randomBytes(32).toString("hex") }, memoryAdapter(db), "script");
    const unread = ownerAnswers(NEW_PASSWORD);
    await assert.rejects(checkOwner(otherSecret, config, unread, { fetch }), {
      message:
        "This BETTER_AUTH_SECRET can't read the TOTP secret, so it isn't the secret used at setup. Load that one" +
        " (your password manager's copy) and run this again. If it's lost, follow Recovery in docs/owner-sign-in.md.",
    });
    assert.deepEqual(unread.log, []);

    // A reset that stopped before TOTP setup, and then a setup that stopped before its code.
    await resetOwner(terminal.scriptAuth, terminal.config, resetPrompts(async () => "a third long passphrase"));
    const notSetUp = { message: "Two-factor sign-in isn't set up for owner@example.com. Run npm run owner:create." };
    await assert.rejects(checkOwner(terminal.scriptAuth, config, ownerAnswers("a third long passphrase"), { fetch }), notSetUp);
    await beginTotpEnrollment(terminal.scriptAuth, OWNER_EMAIL, "a third long passphrase");
    await assert.rejects(checkOwner(terminal.scriptAuth, config, ownerAnswers("a third long passphrase"), { fetch }), notSetUp);
    assert.deepEqual(sent, []);
  });
});
