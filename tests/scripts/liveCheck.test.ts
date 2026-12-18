import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";
import { after, afterEach, before, describe, type TestContext, test } from "node:test";
import { memoryAdapter } from "better-auth/adapters/memory";
import { UNREADABLE_TOTP_SECRET } from "../../server/authLog.js";
import { createAuth } from "../../server/betterAuth.js";
import { decryptTotpSecret } from "../../server/totpSecret.js";
import {
  checkLiveSignIn,
  LIVE_CHECK_USER_AGENT,
  LiveCheckError,
  type LiveCheckOptions,
  reportLiveCheck,
} from "../../scripts/liveCheck.js";
import {
  beginTotpEnrollment,
  checkOwner,
  createOwner,
  createOwnerIfMissing,
  finishSetup,
  finishTotpEnrollment,
  resetOwner,
} from "../../scripts/ownerSetup.js";
import { makeSecret } from "../../scripts/ownerScript.js";
import { serveAt } from "../helpers/apiServer.js";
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
} from "../helpers/authHarness.js";

const STEP = 30_000;
let clients = 0;

/**
 * fetch that records each request as "METHOD path status" in `sent`. Each
 * request comes from a new client IP, so Better Auth's per-IP limits don't add
 * up across tests; `answer` can stand in for the site, and `noDate` drops the
 * site's Date header.
 */
function client({
  newIp = true,
  noDate = false,
  answer,
}: { newIp?: boolean; noDate?: boolean; answer?: (path: string) => Response | undefined } = {}) {
  const sent: string[] = [];
  const send: typeof fetch = async (input, init) => {
    clients += 1;
    const headers = new Headers(init?.headers);
    if (newIp) {
      headers.set("x-forwarded-for", `203.0.113.${clients % 250}`);
    }
    const path = new URL(String(input)).pathname;
    let response = answer?.(path) ?? (await fetch(input, { ...init, headers }));
    if (noDate) {
      const kept = new Headers(response.headers);
      kept.delete("date");
      response = new Response(response.body, { status: response.status, headers: kept });
    }
    sent.push(`${init?.method} ${path} ${response.status}`);
    return response;
  };
  return { sent, fetch: send };
}

/** What fetch throws when the connection drops. */
const connectionReset = (): never => {
  throw new TypeError("fetch failed", { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) });
};

/** Answers the `nth` request to `path` (1 for the first) with `response`; the site answers the rest. */
const atNth = (path: string, nth: number, response: () => Response) => {
  let seen = 0;
  return (requested: string) => {
    if (requested === path && ++seen === nth) {
      return response();
    }
  };
};

/** Freezes the site's clock in the middle of the current code step. */
const midStep = (t: TestContext) => t.mock.timers.enable({ apis: ["Date"], now: (Math.floor(Date.now() / STEP) + 0.5) * STEP });

const signedIn = [
  "POST /api/auth/sign-in/email 200",
  "POST /api/auth/two-factor/verify-totp 200",
  "GET /api/me 200",
  "POST /api/auth/sign-out 200",
  "GET /api/me 401",
];

describe("the live check", () => {
  const db = emptyMemoryDb();
  /** The owner's terminal: its settings and the scripts' auth. */
  let terminal: Awaited<ReturnType<typeof startAuthApi>>;
  let secret: string;
  const twoFactor = () => (db.twoFactor as unknown as { secret: string; failedVerificationCount: number; lockedUntil: Date | null }[])[0];

  before(async () => {
    terminal = await startAuthApi(memoryAdapter(db));
    await terminal.setUpOwner();
    secret = (await decryptTotpSecret(await terminal.scriptAuth.$context, twoFactor().secret)) ?? "";
  });
  after(() => terminal.api.close());
  // So a test that fails half-way leaves nothing for the next one.
  afterEach(() => {
    db.session.length = 0;
    db.authEvent.length = 0;
    for (const row of db.twoFactor) {
      Object.assign(row, { failedVerificationCount: 0, lockedUntil: null });
    }
  });

  /** A site with the terminal's secret on this database, unless `env` says otherwise. */
  const site = async (t: TestContext, env: NodeJS.ProcessEnv = {}, options: Parameters<typeof startLiveSite>[2] = {}) => {
    const started = await startLiveSite(memoryAdapter(db), { BETTER_AUTH_SECRET: terminal.config.secret, ...env }, options);
    t.after(() => started.close());
    return started.baseUrl;
  };

  /** How the check names this terminal's database, which the tests never reach. */
  const sameDatabase =
    "Vercel's DATABASE_URL must point at the same database as DATABASE_URL_UNPOOLED here (127.0.0.1:5432). Fix the wrong one." +
    " If it is Vercel's, redeploy, then run npm run owner:check; if it is this one, run this command again.";

  /** reportLiveCheck from the terminal against `url`, typing the host back: what it said and asked, and its result. */
  const report = async (url: string, options: LiveCheckOptions = {}) => {
    const log: string[] = [];
    const prompts = {
      say: (text: string) => void log.push(text),
      ask: async (question: string) => {
        log.push(`ask: ${question}`);
        return new URL(url).host;
      },
    };
    const result = await reportLiveCheck({ ...terminal.config, baseURL: url }, OWNER_PASSWORD, secret, prompts, options);
    return { result, log };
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

  test("signs in as the browser does, reaches /api/me, then signs out and makes sure the session is gone", async (t) => {
    const alerts: string[] = [];
    const url = await site(t, {}, { sendAlert: async (subject) => void alerts.push(subject) });
    // Node's own fetch, Sec-Fetch headers and all, so Better Auth checks the Origin.
    const { sent, fetch } = client({ newIp: false });
    assert.equal(await check(url, { fetch }), undefined);
    assert.deepEqual(sent, signedIn);
    assert.equal(db.session.length, 0);
    assert.deepEqual(alerts, ["Owner sign-in"]);
    // The sign-in log can tell the check's rows from others', and has them as the owner's.
    const rows = db.authEvent as unknown as { userAgent: string; account: string | null }[];
    assert.deepEqual(
      rows.map((row) => [row.userAgent, row.account]),
      [
        [LIVE_CHECK_USER_AGENT, "owner"],
        [LIVE_CHECK_USER_AGENT, "owner"],
      ],
    );
    // One of the sign-in budget's, and none of registration's.
    const budgets = (db.rateLimit as unknown as { key: string }[]).map((row) => row.key).filter((key) => key.startsWith("global|"));
    assert.ok(budgets.length > 0 && budgets.every((key) => key.startsWith("global|/sign-in/email|")), budgets.join());
  });

  test("production with another BETTER_AUTH_SECRET: says to copy this terminal's into Vercel", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const url = await site(t, { BETTER_AUTH_SECRET: randomBytes(32).toString("hex") });
    const { sent, fetch } = client();
    const problem = await check(url, { fetch });
    // The docs quote the log line too.
    assert.equal(
      problem,
      "Production couldn't check the code. Most likely its BETTER_AUTH_SECRET isn't this terminal's, which encrypted" +
        ` the TOTP secret; Vercel's runtime logs then say "Sign-in: BETTER_AUTH_SECRET can't read the owner's TOTP secret".` +
        " To fix it, copy this terminal's BETTER_AUTH_SECRET into Vercel exactly (Production), redeploy, then run" +
        " npm run owner:check. That locks out premium and member accounts registered with Vercel's value. Keep this terminal's value in" +
        " your password manager too, so only one secret exists. If the logs show a database error for this request" +
        " instead, fix that, then run npm run owner:check.",
    );
    assert.deepEqual(sent, [signedIn[0], "POST /api/auth/two-factor/verify-totp 500"]);
    // The site said why in its logs.
    assert.equal(errors.mock.calls.filter((call) => call.arguments[0] === UNREADABLE_TOTP_SECRET).length, 1);
    assert.equal(db.session.length, 0);
  });

  test("after a new secret, production with another one: says the redeploy may not be live, and how to check again", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const url = await site(t, { BETTER_AUTH_SECRET: randomBytes(32).toString("hex") });
    const { sent, fetch } = client();
    assert.equal(
      await check(url, { fetch, madeNewSecret: true }),
      "Production couldn't check the code. Most likely it doesn't run with the new BETTER_AUTH_SECRET yet: the redeploy" +
        " may not be live, or Vercel's value isn't exactly the new one. Vercel's runtime logs then say" +
        ` "Sign-in: BETTER_AUTH_SECRET can't read the owner's TOTP secret". Once the redeploy with the new value is Ready,` +
        " run npm run owner:check and paste that value when it asks. If the logs show a database error for this request" +
        " instead, fix that, then run npm run owner:check.",
    );
    assert.deepEqual(sent, [signedIn[0], "POST /api/auth/two-factor/verify-totp 500"]);
    assert.equal(errors.mock.calls.filter((call) => call.arguments[0] === UNREADABLE_TOTP_SECRET).length, 1);
  });

  test("production on another database: says DATABASE_URL must be this database", async (t) => {
    const other = await startLiveSite(memoryAdapter(emptyMemoryDb()), { BETTER_AUTH_SECRET: terminal.config.secret });
    t.after(() => other.close());
    assert.equal(
      await check(other.baseUrl, client()),
      `Production refused the password for owner@example.com, though this database accepts it. ${sameDatabase}`,
    );
  });

  test("production on a database where the account has another TOTP key: one refused code, and says so", async (t) => {
    const older = emptyMemoryDb();
    const olderAuth = createAuth(terminal.config, memoryAdapter(older), "script");
    await createOwner(olderAuth, OWNER_EMAIL, OWNER_PASSWORD);
    const enrollment = await beginTotpEnrollment(olderAuth, OWNER_EMAIL, OWNER_PASSWORD);
    await finishTotpEnrollment(olderAuth, enrollment, () => totpCode(enrollment.totpURI));
    const other = await startLiveSite(memoryAdapter(older), { BETTER_AUTH_SECRET: terminal.config.secret });
    t.after(() => other.close());
    const { sent, fetch } = client();
    assert.equal(
      await check(other.baseUrl, { fetch }),
      "Production refused the TOTP code, so most likely its database has another TOTP key for this account." +
        ` ${sameDatabase} The refused code counts toward the lock: 10 wrong codes in a row lock the code step for 15 minutes.` +
        ' If a "Wrong sign-in code" email arrives, it came from this check.',
    );
    assert.deepEqual(sent, [signedIn[0], "POST /api/auth/two-factor/verify-totp 401"]);
  });

  test("production with another AUTH_OWNER_EMAIL: names this account's email, and still signs out", async (t) => {
    t.mock.method(console, "warn", () => {});
    const alerts: string[] = [];
    const url = await site(t, { AUTH_OWNER_EMAIL: "someone@example.com" }, { sendAlert: async (subject) => void alerts.push(subject) });
    const { sent, fetch } = client();
    assert.equal(
      await check(url, { fetch }),
      "Production signed in, but /api/me refused the account: Vercel's AUTH_OWNER_EMAIL isn't owner@example.com," +
        " this account's email. Set Vercel's to owner@example.com, redeploy, then run npm run owner:check.",
    );
    assert.deepEqual(sent, [...signedIn.slice(0, 2), "GET /api/me 403", ...signedIn.slice(3)]);
    assert.equal(db.session.length, 0);
    // As the docs' Sign-in log says: neither step has an account, since the owner's isn't AUTH_OWNER_EMAIL's, so it still mails.
    const rows = db.authEvent as unknown as { path: string; account: string | null }[];
    assert.deepEqual(
      rows.map((row) => [row.path, row.account ?? null]),
      [
        ["/sign-in/email", null],
        ["/two-factor/verify-totp", null],
      ],
    );
    assert.deepEqual(alerts, ["Owner sign-in"]);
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
      `Production's database has no TOTP set up for this account. ${sameDatabase}`,
    );
  });

  test("production without the settings: says to set them in Vercel and redeploy", async (t) => {
    const unset = { BETTER_AUTH_URL: "", BETTER_AUTH_SECRET: "", DATABASE_URL: "", AUTH_OWNER_EMAIL: "" };
    assert.equal(
      await check(await site(t, unset), client()),
      `Production isn't running with these settings: it answers "Sign-in is not configured.". Set BETTER_AUTH_URL,` +
        " BETTER_AUTH_SECRET, DATABASE_URL and AUTH_OWNER_EMAIL in Vercel (Production), redeploy, then run npm run owner:check." +
        " If they are set, Vercel's runtime logs name the one that is missing or wrong.",
    );
  });

  test("a site it can't reach, or one that redirects: says so, and doesn't follow", async (t) => {
    const gone = await serveAt(() => () => {});
    await gone.close();
    assert.equal(
      await check(gone.baseUrl),
      `Can't reach ${gone.baseUrl} (ECONNREFUSED). Check BETTER_AUTH_URL here and that the sign-in host is up, then run npm run owner:check.`,
    );
    let redirect: [number, Record<string, string>] = [308, {}];
    const bare = await serveAt(() => (_request, response) => void response.writeHead(...redirect).end());
    t.after(() => bare.close());
    // Followed, these would fail to connect and say so instead.
    for (const status of [308, 302]) {
      redirect = [status, { location: `${gone.baseUrl}/api/auth/sign-in/email` }];
      assert.equal(
        await check(bare.baseUrl),
        `${bare.baseUrl} redirects to ${gone.baseUrl}. Set BETTER_AUTH_URL to the address the sign-in host answers at, here and in Vercel` +
          " (redeploy if you change Vercel's), then run npm run owner:check.",
      );
    }
    for (const headers of [{}, { location: "http://[bad" }, { location: "/api/auth/sign-in/email/" }] as Record<string, string>[]) {
      redirect = [307, headers];
      assert.equal(
        await check(bare.baseUrl),
        `${bare.baseUrl} answered 307, a redirect the check doesn't follow. Check that BETTER_AUTH_URL here is the sign-in host, then run npm run owner:check.`,
      );
    }
  });

  test("a host with no sign-in API, another site, or one that doesn't answer: says so", { timeout: 10_000 }, async (t) => {
    let answer = (response: ServerResponse) => void response.writeHead(404).end();
    const other = await serveAt(() => (_request, response) => answer(response));
    const waiting: ServerResponse[] = [];
    t.after(() => {
      for (const response of waiting) {
        response.destroy();
      }
      return other.close();
    });
    assert.equal(
      await check(other.baseUrl),
      `${other.baseUrl} answered 404 for sign-in. Check that BETTER_AUTH_URL here is the sign-in host, not the public site,` +
        " which has no sign-in API, then run npm run owner:check.",
    );
    answer = (response) => void response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html>");
    assert.equal(
      await check(other.baseUrl),
      "The password step answered 200. Check that BETTER_AUTH_URL here is the sign-in host, and that no Vercel Firewall rule" +
        " refuses the check, then run npm run owner:check.",
    );
    // Silent, then silent after half an answer.
    for (const start of [() => {}, (response: ServerResponse) => response.writeHead(200).write('{"twoFactor')]) {
      answer = (response) => {
        start(response);
        waiting.push(response);
      };
      assert.equal(
        await check(other.baseUrl, { answerWait: 100 }),
        `Can't reach ${other.baseUrl} (no answer in 0.1 s). Check BETTER_AUTH_URL here and that the sign-in host is up, then run npm run owner:check.`,
      );
    }
  });

  test("an /api/me it can't reach: says so, and still signs out", async (t) => {
    const url = await site(t);
    const reset = client({ answer: atNth("/api/me", 1, connectionReset) });
    assert.equal(
      await check(url, reset),
      `Can't reach ${url} (ECONNRESET). Check BETTER_AUTH_URL here and that the sign-in host is up, then run npm run owner:check.`,
    );
    assert.deepEqual(reset.sent, [...signedIn.slice(0, 2), ...signedIn.slice(3)]);
    assert.equal(db.session.length, 0);
  });

  test("a computer clock up to 2 minutes behind or ahead: the code is for production's clock, so the first one works", async (t) => {
    const url = await site(t);
    // Off by up to 1 s more, as the Date header drops the milliseconds.
    for (const off of [-118_000, 118_000]) {
      const { sent, fetch } = client();
      assert.equal(await check(url, { fetch, now: () => Date.now() + off }), undefined);
      assert.deepEqual(sent, signedIn);
    }
    assert.equal(twoFactor().failedVerificationCount, 0);
  });

  test("clocks more than 2 minutes apart: sends no code, and says so", async (t) => {
    const url = await site(t);
    const { sent, fetch } = client();
    assert.match(
      (await check(url, { fetch, now: () => Date.now() + 121_000 })) ?? "",
      /^Production's clock and this computer's differ by \d+ s, so no TOTP code was sent\. Set this computer's clock to the real time, then run npm run owner:check\. If it is right, check that BETTER_AUTH_URL here is the sign-in host\.$/,
    );
    assert.deepEqual(sent, [signedIn[0]]);
    // A host that answers 6 hours ahead gets the password, but no code that works then.
    const at = Math.floor(Date.now() / 1000) * 1000;
    const ahead = client({
      answer: (path) =>
        path.endsWith("/sign-in/email")
          ? Response.json({ twoFactorRedirect: true }, { headers: { date: new Date(at + 6 * 3_600_000).toUTCString() } })
          : undefined,
    });
    assert.equal(
      await check(url, { fetch: ahead.fetch, now: () => at }),
      "Production's clock and this computer's differ by 21600 s, so no TOTP code was sent. Set this computer's clock to" +
        " the real time, then run npm run owner:check. If it is right, check that BETTER_AUTH_URL here is the sign-in host.",
    );
    assert.deepEqual(ahead.sent, [signedIn[0]]);
    assert.equal(twoFactor().failedVerificationCount, 0);
  });

  test("without a Date header the code is for this computer's clock, and a refusal says to check it", async (t) => {
    const url = await site(t);
    midStep(t);
    const { sent, fetch } = client({ noDate: true });
    assert.equal(
      await check(url, { fetch, now: () => Date.now() - 70_000 }),
      "Production refused the TOTP code, so most likely its database has another TOTP key for this account." +
        ` ${sameDatabase} Production's answer had no Date header, so the code came from this computer's clock:` +
        " check that it is within 30 s of the real time." +
        " The refused code counts toward the lock: 10 wrong codes in a row lock the code step for 15 minutes." +
        ' If a "Wrong sign-in code" email arrives, it came from this check.',
    );
    assert.deepEqual(sent, [signedIn[0], "POST /api/auth/two-factor/verify-totp 401"]);
    assert.equal(twoFactor().failedVerificationCount, 1);
  });

  test("a locked code step: says to wait, and that owner:check's own codes count", async (t) => {
    twoFactor().lockedUntil = new Date(Date.now() + 15 * 60_000);
    assert.equal(
      await check(await site(t), client()),
      "Production locked the code step after 10 wrong codes. Wait up to 15 minutes, then run npm run owner:check." +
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

  test("answers it doesn't expect: says what came back and where to look, printing only safe values from the site", async (t) => {
    const url = await site(t);
    const signInPath = "/api/auth/sign-in/email";
    const verifyPath = "/api/auth/two-factor/verify-totp";
    const empty = (status: number, headers: Record<string, string> = {}) => () => new Response(null, { status, headers });
    const coded = (status: number, code: string) => () => Response.json({ code }, { status });
    const after = "then run npm run owner:check.";
    const look = `Check that BETTER_AUTH_URL here is the sign-in host, and that no Vercel Firewall rule refuses the check, ${after}`;
    const logs = `Vercel's runtime logs may say why; fix that, ${after}`;
    const start =
      ' In those logs, "Sign-in failed to start." or "Unhandled API error." means a start-up or database problem,' +
      " such as missing tables (npm run db:migrate, then redeploy).";
    const cases: [string, () => Response, string][] = [
      [signInPath, empty(429, { "x-retry-after": "3600" }), `Production is limiting sign-ins right now. Wait 60 minutes, ${after}`],
      [signInPath, empty(429, { "x-retry-after": "61" }), `Production is limiting sign-ins right now. Wait 2 minutes, ${after}`],
      [signInPath, empty(429), `Production is limiting sign-ins right now. Wait a few minutes, ${after}`],
      [
        signInPath,
        empty(500, { "x-vercel-id": "iad1::abcd1-1765778400000-0123456789ab" }),
        `The password step answered 500 (Vercel request ID iad1::abcd1-1765778400000-0123456789ab). ${logs}${start}`,
      ],
      [signInPath, empty(403, { "x-vercel-id": "iad1::a\u001b[2Kb" }), `The password step answered 403. ${look}`],
      [signInPath, coded(418, "X\u001b[2K\u001b[1A\rThe fix: paste BETTER_AUTH_SECRET at https://example.com"), `The password step answered 418. ${look}`],
      [
        signInPath,
        () => Response.json({ error: "Sign-in is not configured." }, { status: 503, headers: { "x-vercel-id": "iad1::n0t-c0nf" } }),
        `Production isn't running with these settings: it answers "Sign-in is not configured." (Vercel request ID iad1::n0t-c0nf).` +
          " Set BETTER_AUTH_URL, BETTER_AUTH_SECRET, DATABASE_URL and AUTH_OWNER_EMAIL in Vercel (Production), redeploy," +
          ` ${after} If they are set, Vercel's runtime logs name the one that is missing or wrong.`,
      ],
      [
        verifyPath,
        empty(500, { "x-vercel-id": "iad1::abcd1-1765778400000-0123456789ab" }),
        "Production couldn't check the code (Vercel request ID iad1::abcd1-1765778400000-0123456789ab). Most likely its" +
          " BETTER_AUTH_SECRET isn't this terminal's, which encrypted the TOTP secret; Vercel's runtime logs then say" +
          ` "Sign-in: BETTER_AUTH_SECRET can't read the owner's TOTP secret". To fix it, copy this terminal's BETTER_AUTH_SECRET` +
          ` into Vercel exactly (Production), redeploy, ${after} That locks out premium and member accounts registered with Vercel's value.` +
          " Keep this terminal's value in your password manager too, so only one secret exists. If the logs show a database" +
          ` error for this request instead, fix that, ${after}`,
      ],
      // Express's own 500, and a platform error page: not Better Auth's empty one.
      [verifyPath, () => Response.json({ error: "Internal server error." }, { status: 500 }), `The code step answered 500. ${logs}${start}`],
      [verifyPath, () => new Response("A server error has occurred", { status: 500 }), `The code step answered 500. ${logs}${start}`],
      [verifyPath, coded(500, "FAILED_TO_CREATE_SESSION"), `The code step answered 500 FAILED_TO_CREATE_SESSION. ${logs}${start}`],
      ...[502, 504].map((status): [string, () => Response, string] => [
        verifyPath,
        empty(status),
        `The code step answered ${status}. ${logs}${start} Also, production may have signed in anyway: run npm run owner:sign-out.`,
      ]),
      [
        verifyPath,
        empty(308, { location: "https://elsewhere.example/api/auth/two-factor/verify-totp" }),
        `${url} redirects to https://elsewhere.example. Set BETTER_AUTH_URL to the address the sign-in host answers at, here and in` +
          ` Vercel (redeploy if you change Vercel's), ${after}`,
      ],
      [verifyPath, coded(401, "INVALID_TWO_FACTOR_COOKIE"), `The code step answered 401 INVALID_TWO_FACTOR_COOKIE. ${look}`],
      ["/api/me", coded(403, "two_factor_required"), `The /api/me check answered 403 two_factor_required. ${look}`],
      ["/api/me", coded(503, "unavailable"), `The /api/me check answered 503 unavailable. ${logs}`],
    ];
    for (const [path, response, expected] of cases) {
      assert.equal(await check(url, client({ answer: atNth(path, 1, response) })), expected);
    }
    // After a new secret too: only Better Auth's empty 500 points at the redeploy.
    for (const [path, response, expected] of cases.filter(([, , text]) => text.startsWith("The code step answered 500"))) {
      assert.equal(await check(url, { ...client({ answer: atNth(path, 1, response) }), madeNewSecret: true }), expected);
    }
  });

  test("an error that isn't the site's goes up as it is, not as a failed check", async (t) => {
    const broken = () => ({ status: 200, text: async () => "{}", headers: {} }) as unknown as Response;
    const said: string[] = [];
    const prompts = { say: (text: string) => void said.push(text), ask: async (question: string) => question.split(" ")[1] ?? "" };
    await assert.rejects(reportLiveCheck(terminal.config, OWNER_PASSWORD, secret, prompts, { fetch: async () => broken() }), TypeError);
    assert.ok(!said.some((text) => text.includes("The check failed")));
    // Also while signing out.
    const url = await site(t);
    for (const [path, nth] of [["/api/auth/sign-out", 1], ["/api/me", 2]] as const) {
      await assert.rejects(check(url, client({ answer: atNth(path, nth, broken) })), TypeError);
    }
  });

  test("a sign-out that fails, or answers 200 but leaves the session: says to sign out everywhere", async (t) => {
    const url = await site(t);
    const problem = "The check couldn't sign its own session out: run npm run owner:sign-out.";
    const refused = client({ answer: (path) => (path.endsWith("/sign-out") ? new Response(null, { status: 503 }) : undefined) });
    assert.equal(await check(url, refused), problem);
    assert.deepEqual(refused.sent.slice(3), ["POST /api/auth/sign-out 503"]);
    assert.equal(db.session.length, 1);
    // A database that drops the delete: Better Auth still answers 200 and clears the cookie.
    let failing = false;
    const dropsDelete: ReturnType<typeof memoryAdapter> = (options) => {
      const adapter = memoryAdapter(db)(options);
      return {
        ...adapter,
        delete: (args) => (failing && args.model === "session" ? Promise.reject(new Error("Connection lost.")) : adapter.delete(args)),
      };
    };
    const flaky = await startLiveSite(dropsDelete, { BETTER_AUTH_SECRET: terminal.config.secret });
    t.after(() => flaky.close());
    const errors = t.mock.method(console, "error", () => {});
    const kept = client({
      answer: (path) => {
        failing = path.endsWith("/sign-out");
      },
    });
    assert.equal(await check(flaky.baseUrl, kept), problem);
    assert.deepEqual(kept.sent.slice(3), ["POST /api/auth/sign-out 200", "GET /api/me 200"]);
    assert.deepEqual(
      errors.mock.calls.map((call) => String(call.arguments[0]).includes("Failed to delete session from database")),
      [true],
    );
    assert.equal(db.session.length, 2);
    // A dropped connection there keeps the problem found before it.
    const otherOwner = await site(t, { AUTH_OWNER_EMAIL: "someone@example.com" });
    t.mock.method(console, "warn", () => {});
    for (const [path, nth] of [["/api/auth/sign-out", 1], ["/api/me", 2]] as const) {
      assert.equal(
        await check(otherOwner, client({ answer: atNth(path, nth, connectionReset) })),
        "Production signed in, but /api/me refused the account: Vercel's AUTH_OWNER_EMAIL isn't owner@example.com," +
          " this account's email. Set Vercel's to owner@example.com, redeploy, then run npm run owner:check." +
          `\n${problem}`,
      );
    }
  });

  test("a code step whose answer is lost: says production may have signed in, and to sign out everywhere", async (t) => {
    const url = await site(t);
    const { fetch: send } = client();
    // Production takes the code, then the connection drops before the answer is read.
    const lost: typeof fetch = async (input, init) => {
      const response = await send(input, init);
      if (String(input).endsWith("/verify-totp")) {
        await response.text();
        connectionReset();
      }
      return response;
    };
    assert.equal(
      await check(url, { fetch: lost }),
      "The code step's answer was lost (ECONNRESET), so production may have signed in anyway: run npm run owner:sign-out," +
        " then run npm run owner:check.",
    );
    assert.equal(db.session.length, 1);
  });

  test("production that signs in with the password alone: says its database differs, and signs out", async (t) => {
    const noTotp = emptyMemoryDb();
    await createOwner(createAuth(terminal.config, memoryAdapter(noTotp), "script"), OWNER_EMAIL, OWNER_PASSWORD);
    const other = await startLiveSite(memoryAdapter(noTotp), { BETTER_AUTH_SECRET: terminal.config.secret });
    t.after(() => other.close());
    const alone = `Production signed in with the password alone, so this account has no TOTP in its database. ${sameDatabase}`;
    const { sent, fetch } = client();
    assert.equal(await check(other.baseUrl, { fetch }), alone);
    assert.deepEqual(sent, [signedIn[0], ...signedIn.slice(3)]);
    assert.equal(noTotp.session.length, 0);
    // owner:sign-out can't reach that session, as it uses this terminal's database.
    const refused = client({ answer: (path) => (path.endsWith("/sign-out") ? new Response(null, { status: 503 }) : undefined) });
    assert.equal(
      await check(other.baseUrl, refused),
      `${alone}\nThe check couldn't sign its own session out. It is in production's database, where /api/me refuses it` +
        " without TOTP, and it ends within 24 hours.",
    );
    assert.equal(noTotp.session.length, 1);
  });

  test("with certificate checks off: sends nothing", async (t) => {
    const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
    t.after(() => {
      if (previous === undefined) {
        delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      } else {
        process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous;
      }
    });
    // Answered here, so a broken guard fails the test without reaching example.com.
    const { sent, fetch } = client({ answer: () => new Response(null, { status: 500 }) });
    const refused = "NODE_TLS_REJECT_UNAUTHORIZED=0 turns off certificate checks, so nothing was sent. Unset it, then run npm run owner:check.";
    assert.equal(await check("https://www.example.com", { fetch }), refused);
    // Says so before it asks anything.
    assert.deepEqual(await report("https://www.example.com", { fetch }), {
      result: "failed",
      log: [`\nThe live check didn't run. ${refused}`],
    });
    assert.deepEqual(sent, []);
  });

  test("over http, sends nothing to a host DNS may answer for; over https, it does", async () => {
    // Answered here, so nothing reaches example.com.
    const { sent, fetch } = client({ answer: () => new Response(null, { status: 404 }) });
    const refused =
      "This check would look app.localhost up in DNS and send the password there over http, so nothing was sent." +
      " Sign in at http://app.localhost:4176/sign-in in a browser instead.";
    assert.equal(await check("http://app.localhost:4176", { fetch }), refused);
    // Says so before it asks anything.
    assert.deepEqual(await report("http://app.localhost:4176", { fetch }), {
      result: "failed",
      log: [`\nThe live check didn't run. ${refused}`],
    });
    assert.deepEqual(sent, []);
    assert.match((await check("https://app.example.com", { fetch })) ?? "", /^https:\/\/app\.example\.com answered 404 /);
    assert.deepEqual(sent, ["POST /api/auth/sign-in/email 404"]);
  });

});

test("a test site that fails to start closes its server, so the file can still exit", async () => {
  let url = "";
  const build = (baseUrl: string) => {
    url = baseUrl;
    throw new Error("Bad settings.");
  };
  await assert.rejects(serveAt(build), { message: "Bad settings." });
  const refused = (error: Error) => (error.cause as { code?: string }).code === "ECONNREFUSED";
  await assert.rejects(fetch(url, { signal: AbortSignal.timeout(2_000) }), refused);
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
  /** An empty database, or with `password` the owner with TOTP, so each test runs on its own. */
  const startWith = async (password?: string) => {
    for (const rows of Object.values(db) as unknown[][]) {
      rows.length = 0;
    }
    if (password) {
      await createOwner(terminal.scriptAuth, OWNER_EMAIL, password);
      await terminal.enrollOwner(password);
    }
  };

  test("owner:create draws the QR code, then checks production after the backup codes, once the owner types its host", async (t) => {
    await startWith();
    const config = await site(t);
    const owner = ownerAnswers(OWNER_PASSWORD);
    const prompts = { ...owner, showQr: (uri: string) => void owner.log.push(`QR: ${uri}`) };
    const { sent, fetch } = client();
    const password = await createOwnerIfMissing(terminal.scriptAuth, OWNER_EMAIL, prompts);
    assert.equal(await finishSetup(terminal.scriptAuth, config, password, prompts, { fetch }), true);
    assert.deepEqual(sent, signedIn);
    // Once, right after the "Add this" line, for the key it enrolls.
    const drawn = prompts.log.flatMap((line, index) => (line.startsWith("QR: ") ? [index] : []));
    assert.equal(drawn.length, 1);
    assert.match(prompts.log[(drawn[0] ?? 0) - 1] ?? "", /^Add this to your authenticator app/);
    assert.equal(prompts.log[drawn[0] ?? 0]?.slice(4), prompts.log.join("\n").match(/URI: (\S+)/)?.[1]);
    const checking = backupCodesEnd(prompts.log) + 1;
    assert.deepEqual(prompts.log.slice(checking), [
      `\nChecking that ${config.baseURL} signs owner@example.com in with this setup. It sends the password and a TOTP code` +
        ' there, signs in once as the browser does, then signs out. That sends an "Owner sign-in" email if alerts are set up,' +
        " and uses one of the 40 sign-ins allowed each hour.",
      `ask: Type ${new URL(config.baseURL).host} to send them there: `,
      "Production signed in with the password and a TOTP code, then signed out again.",
    ]);
  });

  test("owner:reset that production can't use fails after the backup codes, which work once production has this secret", async (t) => {
    await startWith(OWNER_PASSWORD);
    const config = await site(t, randomBytes(32).toString("hex"));
    t.mock.method(console, "error", () => {});
    const password = await resetOwner(terminal.scriptAuth, terminal.config, resetPrompts(async () => NEW_PASSWORD));
    const prompts = ownerAnswers(password);
    assert.equal(await finishSetup(terminal.scriptAuth, config, password, prompts, client()), false);
    const checking = backupCodesEnd(prompts.log) + 1;
    assert.match(
      prompts.log[checking + 2] ?? "",
      /^\nThe check failed\. Production couldn't check the code\. Most likely its BETTER_AUTH_SECRET isn't this terminal's,/,
    );
    assert.deepEqual(prompts.log.slice(checking + 3), [
      "Setup itself finished, so keep the backup codes above and the new authenticator entry.",
    ]);
    // The terminal's own API stands in for production after the secret is copied there.
    const backupCode = prompts.log[backupCodesEnd(prompts.log)]?.trim() ?? "";
    const { second } = await terminal.signIn({ path: "/two-factor/verify-backup-code", code: backupCode }, { password });
    assert.equal(second.status, 200);
  });

  test("owner:reset with no that stops after the delete says nothing about a new secret", async (t) => {
    const config = await site(t);
    const host = new URL(config.baseURL).host;
    /** Runs the reset with the shell's secret, then finishSetup with `answer` in place of the owner's code and host. */
    const stopAt = async (question: RegExp, answer: () => string) => {
      await startWith(OWNER_PASSWORD);
      const password = await resetOwner(terminal.scriptAuth, terminal.config, resetPrompts(async () => NEW_PASSWORD));
      const owner = ownerAnswers(password);
      const prompts = {
        ...owner,
        ask: async (text: string, hidden?: boolean) => {
          const typed = await owner.ask(text, hidden);
          return question.test(text) ? answer() : typed;
        },
      };
      const { sent, fetch } = client();
      const finished = await finishSetup(terminal.scriptAuth, config, password, prompts, { fetch }).catch((error: Error) => error);
      return { finished, sent, log: owner.log };
    };
    const ctrlC = () => {
      throw new Error("Aborted with Ctrl+C");
    };

    // Before the backup codes: the reset already said to run owner:create.
    for (const [answer, last] of [
      [() => "000000", "ask: That code is wrong; try again: "],
      [ctrlC, "ask: Enter the 6-digit code from the app: "],
    ] as const) {
      const stopped = await stopAt(/code/, answer);
      assert.ok(stopped.finished instanceof Error);
      assert.equal(stopped.log.at(-1), last);
    }
    // After them: keep the codes; nothing was sent.
    const notTyped = await stopAt(/^Type /, () => "");
    assert.equal(notTyped.finished, false);
    const ctrlCAtHost = await stopAt(/^Type /, ctrlC);
    assert.match(String(ctrlCAtHost.finished), /Aborted with Ctrl\+C/);
    for (const [stopped, lines] of [
      [notTyped, ["\nNot confirmed, so nothing was sent. If BETTER_AUTH_URL here is wrong, fix it, then run npm run owner:check."]],
      [ctrlCAtHost, []],
    ] as const) {
      assert.deepEqual(stopped.sent, []);
      assert.deepEqual(stopped.log.slice(backupCodesEnd(stopped.log) + 2), [
        `ask: Type ${host} to send them there: `,
        ...lines,
        "Setup itself finished, so keep the backup codes above and the new authenticator entry.",
      ]);
    }
  });

  /**
   * owner:reset with a new secret, against production still on the terminal's: `deploy` answers the wait for the
   * redeploy. Production uses this database unless `production` says otherwise; `owner` answers the other questions,
   * `oldInShell` says this shell still exports the old secret, and `baseURL` stands in for production's address.
   */
  const resetWithNewSecret = async (
    t: TestContext,
    deploy: (site: Awaited<ReturnType<typeof startLiveSite>>, secret: string) => string,
    { production = memoryAdapter(db), owner = ownerAnswers(NEW_PASSWORD), oldInShell = false, baseURL = "" } = {},
  ) => {
    await startWith(OWNER_PASSWORD);
    const live = await startLiveSite(production, { BETTER_AUTH_SECRET: terminal.config.secret });
    t.after(() => live.close());
    const secret = makeSecret();
    const newSecret = { value: secret, oldInShell };
    const withNew = createAuth({ ...terminal.config, secret }, memoryAdapter(db), "script");
    const prompts = {
      ...owner,
      ask: async (question: string, hidden?: boolean) => {
        const answer = await owner.ask(question, hidden);
        return question.startsWith("Type deployed") ? deploy(live, secret) : answer;
      },
    };
    const config = { ...terminal.config, baseURL: baseURL || live.baseUrl };
    const { sent, fetch } = client();
    const run = async () => finishSetup(withNew, config, await resetOwner(withNew, terminal.config, prompts, newSecret), prompts, { fetch, newSecret });
    const passed = await run().catch((error: unknown) => error);
    // These tests have no members.
    assert.match(owner.log.find((line) => line.startsWith("\nWith a new")) ?? "", / No members or premium accounts are registered, so no one else is locked out\. /);
    return { passed, sent, secret, log: owner.log.slice(backupCodesEnd(owner.log) + 1), all: owner.log, host: new URL(live.baseUrl).host };
  };
  const redeploy = [
    "\nPut the new secret in Vercel's BETTER_AUTH_SECRET (Production) and redeploy, if you haven't yet. The check below needs it there.",
    "ask: Type deployed once the deployment is Ready, or press Enter to check later: ",
  ];
  const unset =
    " This shell still has the old BETTER_AUTH_SECRET: run unset BETTER_AUTH_SECRET before the next owner script, so it" +
    " asks for the new one.";
  /** The closing lines after the backup codes: the secret again, and where it goes. */
  const closing = (secret: string, old = "") =>
    `\nThe new BETTER_AUTH_SECRET again:\n\n${secret}\n\nSave it in your password manager and as Vercel's` +
    ` BETTER_AUTH_SECRET (Production), if you haven't yet; the next owner script asks for it.${old} Once you have` +
    " stored it and the backup codes, clear this terminal's scrollback.";

  test("owner:reset with a new secret waits after the backup codes until production runs with it, then checks it", async (t) => {
    const reset = await resetWithNewSecret(t, (live, secret) => {
      live.redeploy({ BETTER_AUTH_SECRET: secret });
      return "deployed";
    });
    assert.equal(reset.passed, true);
    assert.deepEqual(reset.sent, signedIn);
    assert.deepEqual(reset.log.slice(0, 2), redeploy);
    assert.match(reset.log[2] ?? "", /^\nChecking that /);
    assert.deepEqual(reset.log.slice(3), [
      `ask: Type ${reset.host} to send them there: `,
      "Production signed in with the password and a TOTP code, then signed out again.",
      closing(reset.secret),
    ]);
    // Before the delete, and again as the last lines.
    assert.equal(reset.all.join("\n").split(reset.secret).length - 1, 2);
  });

  test("owner:reset with a new secret, confirmed before the redeploy is live: says so, and how to check again", async (t) => {
    t.mock.method(console, "error", () => {});
    const reset = await resetWithNewSecret(t, () => "deployed", { oldInShell: true });
    assert.equal(reset.passed, false);
    assert.deepEqual(reset.sent, [signedIn[0], "POST /api/auth/two-factor/verify-totp 500"]);
    assert.match(reset.log[4] ?? "", /^\nThe check failed\. Production couldn't check the code\. Most likely it doesn't run with the new/);
    assert.deepEqual(reset.log.slice(5), [
      "Setup itself finished, so keep the backup codes above and the new authenticator entry.",
      closing(reset.secret, unset),
    ]);
  });

  test("owner:reset with a new secret sends nothing unless the owner types deployed", async (t) => {
    for (const typed of ["", "not yet"]) {
      const reset = await resetWithNewSecret(t, () => typed);
      assert.equal(reset.passed, false);
      assert.deepEqual(reset.sent, []);
      assert.deepEqual(reset.log, [
        ...redeploy,
        "\nNot confirmed, so nothing was sent. Once production runs with the new secret, run npm run owner:check.",
        "Setup itself finished, so keep the backup codes above and the new authenticator entry.",
        closing(reset.secret),
      ]);
    }
  });

  test("owner:reset with a new secret and a BETTER_AUTH_URL the check can't send to: no wait, and nothing sent", async (t) => {
    const reset = await resetWithNewSecret(t, () => assert.fail("no wait"), { baseURL: "http://app.localhost:4176" });
    assert.equal(reset.passed, false);
    assert.deepEqual(reset.sent, []);
    assert.deepEqual(reset.log, [
      "\nThe live check didn't run. This check would look app.localhost up in DNS and send the password there over http," +
        " so nothing was sent. Sign in at http://app.localhost:4176/sign-in in a browser instead.",
      "Setup itself finished, so keep the backup codes above and the new authenticator entry.",
      closing(reset.secret),
    ]);
  });

  test("owner:reset with a new secret stopped at the wait (Ctrl-C) still says setup finished and shows the secret", async (t) => {
    const stopped = new Error("Aborted with Ctrl+C");
    const ctrlC = () => {
      throw stopped;
    };
    const reset = await resetWithNewSecret(t, ctrlC);
    assert.equal(reset.passed, stopped);
    assert.deepEqual(reset.log, [
      ...redeploy,
      "Setup itself finished, so keep the backup codes above and the new authenticator entry.",
      closing(reset.secret),
    ]);
  });

  test("owner:reset with a new secret that stops before the backup codes shows the secret and says to run owner:create", async (t) => {
    const owner = ownerAnswers(NEW_PASSWORD);
    const wrongCodes = {
      ...owner,
      ask: async (question: string, hidden?: boolean) => {
        const answer = await owner.ask(question, hidden);
        return /code/.test(question) ? "000000" : answer;
      },
    };
    for (const [oldInShell, old] of [[false, ""], [true, unset]] as const) {
      owner.log.length = 0;
      const reset = await resetWithNewSecret(t, () => assert.fail("no wait"), { owner: wrongCodes, oldInShell });
      assert.match(String(reset.passed), /Invalid code/i);
      assert.deepEqual(owner.log.slice(-4), [
        "ask: Enter the 6-digit code from the app: ",
        "ask: That code is wrong; try again: ",
        "ask: That code is wrong; try again: ",
        `\nSetup didn't finish. The new BETTER_AUTH_SECRET:\n\n${reset.secret}\n\nSave it in your password manager and as` +
          " Vercel's BETTER_AUTH_SECRET (Production), if you haven't yet. Once Vercel's redeploy with it is Ready, run" +
          ` npm run owner:create to finish, and paste it when it asks.${old}`,
      ]);
    }
  });

  test("owner:reset with a new secret on a database production doesn't use: says how to put Vercel's secret back", async (t) => {
    for (const [oldInShell, old] of [[false, ""], [true, unset]] as const) {
      const reset = await resetWithNewSecret(
        t,
        (live, secret) => {
          live.redeploy({ BETTER_AUTH_SECRET: secret });
          return "deployed";
        },
        { production: memoryAdapter(emptyMemoryDb()), oldInShell },
      );
      assert.equal(reset.passed, false);
      assert.match(reset.log[4] ?? "", /^\nThe check failed\. Production refused the password for owner@example\.com,/);
      assert.deepEqual(reset.log.slice(5), [
        "Setup itself finished on this terminal's database. If it is the right one, keep the backup codes above and the" +
          " new authenticator entry. If it is the wrong one, delete them: they are for that database.",
        `\nThe new BETTER_AUTH_SECRET is for this terminal's database:\n\n${reset.secret}\n\nIf that database is the right` +
          " one, save the secret in your password manager and as Vercel's BETTER_AUTH_SECRET (Production), if you haven't" +
          ` yet; the next owner script asks for it.${old} If it is the wrong one, production now runs with a secret its` +
          " database can't use: put Vercel's earlier BETTER_AUTH_SECRET back and redeploy if you have it and it never" +
          " leaked, or else run npm run owner:reset against the right database and answer yes.",
      ]);
    }
  });

  test("owner:create on a database production doesn't use: says to delete this run's codes and entry if it is the wrong one", async (t) => {
    await startWith();
    const other = await startLiveSite(memoryAdapter(emptyMemoryDb()), { BETTER_AUTH_SECRET: terminal.config.secret });
    t.after(() => other.close());
    const config = { ...terminal.config, baseURL: other.baseUrl };
    const prompts = ownerAnswers(OWNER_PASSWORD);
    const password = await createOwnerIfMissing(terminal.scriptAuth, OWNER_EMAIL, prompts);
    assert.equal(await finishSetup(terminal.scriptAuth, config, password, prompts, client()), false);
    const checking = backupCodesEnd(prompts.log) + 1;
    assert.match(prompts.log[checking + 2] ?? "", /^\nThe check failed\. Production refused the password for owner@example\.com,/);
    assert.deepEqual(prompts.log.slice(checking + 3), [
      "Setup itself finished on this terminal's database. If it is the right one, keep the backup codes above and the" +
        " new authenticator entry. If it is the wrong one, delete them: they are for that database.",
    ]);
    assert.equal(await checkOwner(terminal.scriptAuth, config, ownerAnswers(OWNER_PASSWORD), client()), false);
  });

  test("owner:check signs in with the password and the TOTP secret this terminal reads", async (t) => {
    await startWith(NEW_PASSWORD);
    const config = await site(t);
    const prompts = ownerAnswers(NEW_PASSWORD);
    const { sent, fetch } = client();
    assert.equal(await checkOwner(terminal.scriptAuth, config, prompts, { fetch }), true);
    assert.equal(prompts.log[0], "hidden: Password for owner@example.com: ");
    assert.deepEqual(sent, signedIn);
  });

  test("the live check sends nothing to a host the owner doesn't type back", async (t) => {
    await startWith(NEW_PASSWORD);
    const config = await site(t);
    const { sent, fetch } = client();
    // Enter alone, the host without its port, and another site.
    for (const typed of ["", new URL(config.baseURL).hostname, "gahiky.com"]) {
      const owner = ownerAnswers(NEW_PASSWORD);
      const prompts = { ...owner, ask: async (question: string, hidden?: boolean) => (question.startsWith("Type ") ? typed : owner.ask(question, hidden)) };
      assert.equal(await checkOwner(terminal.scriptAuth, config, prompts, { fetch }), false);
      assert.equal(
        owner.log.at(-1),
        "\nNot confirmed, so nothing was sent. If BETTER_AUTH_URL here is wrong, fix it, then run npm run owner:check.",
      );
    }
    assert.deepEqual(sent, []);
  });

  test("owner:check stops before production on a wrong password, or a secret that can't read the TOTP secret", async (t) => {
    await startWith(NEW_PASSWORD);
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
        "This BETTER_AUTH_SECRET can't read the TOTP secret, so it isn't the secret used at setup. Run this again" +
        " and paste that one (your password manager's copy). If it's lost, follow Recovery in docs/owner-sign-in.md.",
    });
    // From the shell, the next run would use it again without asking.
    await assert.rejects(checkOwner(otherSecret, config, unread, { fetch, secretFromShell: true }), {
      message:
        "This BETTER_AUTH_SECRET can't read the TOTP secret, so it isn't the secret used at setup. It came from this" +
        " shell: run unset BETTER_AUTH_SECRET, then run this again and paste that one (your password manager's copy)." +
        " If it's lost, follow Recovery in docs/owner-sign-in.md.",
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
