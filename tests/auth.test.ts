import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { memoryAdapter } from "better-auth/adapters/memory";
import express from "express";
import { parseAuthConfig } from "../server/authConfig.js";
import { createApp } from "../server/app.js";
import { type Auth, createAuth, createPool } from "../server/betterAuth.js";
import { createRequireOwner } from "../server/ownerGate.js";
import { beginTotpEnrollment, createOwner, finishTotpEnrollment, signOutEverywhere } from "../scripts/ownerSetup.js";
import { startApiServer } from "./apiServer.js";
import {
  authEnv,
  cookieHeader,
  cookiesOf,
  countingAdapter,
  emptyMemoryDb,
  OWNER_EMAIL,
  OWNER_PASSWORD,
  ORIGIN,
  startAuthApi,
  totpCode,
} from "./authHarness.js";

describe("auth settings", () => {
  const valid = authEnv();

  test("all four unset means sign-in is off, not an error", () => {
    assert.deepEqual(parseAuthConfig({}, []), { unset: true });
  });

  test("a partial setup is an error", () => {
    const result = parseAuthConfig({ BETTER_AUTH_URL: "https://example.com" }, []);
    assert.ok("error" in result);
    assert.match(result.error, /BETTER_AUTH_SECRET/);
  });

  for (const [name, value] of [
    ["BETTER_AUTH_URL", "http://example.com"],
    ["BETTER_AUTH_URL", "https://example.com/app"],
    ["BETTER_AUTH_SECRET", "too-short"],
    ["BETTER_AUTH_SECRET", "better-auth-secret-12345678901234567890"],
    ["DATABASE_URL", "postgres://user:pass@db.example.com/app"],
    ["DATABASE_URL", "postgres://user:pass@db.example.com/app?sslmode=prefer"],
    ["DATABASE_URL", "mysql://user:pass@127.0.0.1/app"],
    ["DATABASE_URL", "postgres://user:pass@localhost/app?host=db.example.com"],
    ["DATABASE_URL", "postgres://user:pass@127.0.0.1/app?hostaddr=192.0.2.1"],
    ["DATABASE_URL", "postgres://user:pass@[::1]/app?port=6543"],
    ["AUTH_OWNER_EMAIL", "not-an-email"],
  ] as const) {
    test(`rejects ${name}=${value}`, () => {
      assert.ok("error" in parseAuthConfig({ ...valid, [name]: value }, []));
    });
  }

  test("remote databases get verified TLS; the owner email is normalized", () => {
    const result = parseAuthConfig(
      {
        ...valid,
        DATABASE_URL: "postgres://user:pass@db.example.com/app?sslmode=require",
        AUTH_OWNER_EMAIL: " Owner@Example.com ",
      },
      ["http://127.0.0.1:5173"],
    );
    assert.ok("config" in result);
    assert.equal(new URL(result.config.databaseUrl).searchParams.get("sslmode"), "verify-full");
    assert.equal(result.config.ownerEmail, "owner@example.com");
    assert.deepEqual(result.config.trustedOrigins, [ORIGIN, "http://127.0.0.1:5173"]);
  });
});

describe("sign-in without configuration", () => {
  let api: Awaited<ReturnType<typeof startApiServer>>;
  before(async () => {
    api = await startApiServer(createApp({ env: {} }));
  });
  after(() => api.close());

  test("/api/me and /api/auth refuse with 503", async () => {
    const me = await fetch(`${api.baseUrl}/api/me`);
    assert.equal(me.status, 503);
    assert.equal((await me.json()).code, "not_configured");
    const signIn = await fetch(`${api.baseUrl}/api/auth/sign-in/email`, { method: "POST" });
    assert.equal(signIn.status, 503);
  });
});

describe("owner sign-in", () => {
  const db = emptyMemoryDb();
  let harness: Awaited<ReturnType<typeof startAuthApi>>;
  let backupCodes: string[];
  let totpURI: string;
  let passwordOnlyCookie: string;

  before(async () => {
    harness = await startAuthApi(memoryAdapter(db));
    await createOwner(harness.scriptAuth, OWNER_EMAIL, OWNER_PASSWORD);
  });
  after(() => harness.api.close());

  test("no session is 401", async () => {
    const response = await harness.me();
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("cache-control"), "no-store");
  });

  test("a password-only session is refused until TOTP is set up", async () => {
    const signIn = await harness.post("/sign-in/email", { email: OWNER_EMAIL, password: OWNER_PASSWORD });
    assert.equal(signIn.status, 200);
    passwordOnlyCookie = cookieHeader(cookiesOf(signIn));
    const response = await harness.me(passwordOnlyCookie);
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, "two_factor_required");
  });

  test("setting up TOTP signs out the earlier password-only session", async () => {
    const enrollment = await beginTotpEnrollment(harness.scriptAuth, OWNER_EMAIL, OWNER_PASSWORD);
    await finishTotpEnrollment(harness.scriptAuth, enrollment, totpCode(enrollment.totpURI));
    ({ backupCodes, totpURI } = enrollment);
    assert.equal(backupCodes.length, 10);
    assert.equal((await harness.me(passwordOnlyCookie)).status, 401);
  });

  test("the password alone gives no session once TOTP is on", async () => {
    const response = await harness.post("/sign-in/email", { email: OWNER_EMAIL, password: OWNER_PASSWORD });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).twoFactorRedirect, true);
    const cookies = cookiesOf(response);
    assert.ok(cookies.has("better-auth.two_factor"));
    assert.ok(!cookies.has("better-auth.session_token"));
  });

  test("password + TOTP reaches /api/me", async () => {
    const { second, cookies } = await harness.signIn({ path: "/two-factor/verify-totp", code: totpCode(totpURI) });
    assert.equal(second.status, 200);
    const response = await harness.me(cookieHeader(cookies));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { email: OWNER_EMAIL });
  });

  test("password + backup code reaches /api/me, and each code works once", async () => {
    const [code] = backupCodes;
    const first = await harness.signIn({ path: "/two-factor/verify-backup-code", code });
    assert.equal(first.second.status, 200);
    assert.equal((await harness.me(cookieHeader(first.cookies))).status, 200);
    const reused = await harness.signIn({ path: "/two-factor/verify-backup-code", code });
    assert.notEqual(reused.second.status, 200);
  });

  test("a wrong code gives no session", async () => {
    const wrong = totpCode(totpURI) === "000000" ? "111111" : "000000";
    const { second, cookies } = await harness.signIn({ path: "/two-factor/verify-totp", code: wrong });
    assert.notEqual(second.status, 200);
    assert.ok(!cookies.has("better-auth.session_token"));
  });

  test("trusted devices are refused", async () => {
    const first = await harness.post("/sign-in/email", { email: OWNER_EMAIL, password: OWNER_PASSWORD });
    const response = await harness.post(
      "/two-factor/verify-totp",
      { code: totpCode(totpURI), trustDevice: true },
      { cookie: cookieHeader(cookiesOf(first)), origin: ORIGIN },
    );
    assert.equal(response.status, 400);
    assert.ok(!cookiesOf(response).has("better-auth.trust_device"));
  });

  test("enrollment and account endpoints are not reachable over HTTP", async () => {
    const { cookies } = await harness.signIn({ path: "/two-factor/verify-totp", code: totpCode(totpURI) });
    const cookie = cookieHeader(cookies);
    for (const path of [
      "/sign-up/email",
      "/two-factor/enable",
      "/two-factor/disable",
      "/two-factor/get-totp-uri",
      "/two-factor/generate-backup-codes",
      "/change-password",
      "/change-email",
      "/update-user",
      "/delete-user",
      "/revoke-sessions",
      "/update-session",
      "/GET-SESSION",
      "/get-session/",
      "/no-such-endpoint",
    ]) {
      const rateLimitRows = db.rateLimit.length;
      const response = await harness.post(path, { password: OWNER_PASSWORD }, { cookie, origin: ORIGIN });
      assert.equal(response.status, 404, path);
      // Refused before Better Auth, so its rate limiter stores nothing for junk paths.
      assert.equal(db.rateLimit.length, rateLimitRows, path);
    }
  });

  test("Better Auth's own allowlist also refuses script-only endpoints", async () => {
    const settings = parseAuthConfig(authEnv(), [ORIGIN]);
    assert.ok("config" in settings);
    const httpAuth = createAuth(settings.config, memoryAdapter(emptyMemoryDb()));
    for (const path of ["/two-factor/enable", "/sign-up/email", "/change-password"]) {
      const response = await httpAuth.handler(
        new Request(`${ORIGIN}/api/auth${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: ORIGIN, "x-forwarded-for": "192.0.2.9" },
          body: JSON.stringify({ email: "x@example.com", password: OWNER_PASSWORD, name: "x" }),
        }),
      );
      assert.equal(response.status, 404, path);
    }
  });

  test("auth bodies are JSON only and capped at 10 kB", async () => {
    const big = await harness.post("/sign-in/email", { email: OWNER_EMAIL, password: "x".repeat(11_000) });
    assert.equal(big.status, 413);
    const form = await fetch(`${harness.api.baseUrl}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN },
      body: new URLSearchParams({ email: OWNER_EMAIL, password: OWNER_PASSWORD }),
    });
    assert.equal(form.status, 415);
  });

  test("a cross-site POST with the session cookie is refused", async () => {
    const { cookies } = await harness.signIn({ path: "/two-factor/verify-totp", code: totpCode(totpURI) });
    const cookie = cookieHeader(cookies);
    const response = await harness.post("/sign-out", {}, { cookie, origin: "https://evil.example" });
    assert.equal(response.status, 403);
    assert.equal((await harness.me(cookie)).status, 200);
  });

  test("sign-out ends the session", async () => {
    const { cookies } = await harness.signIn({ path: "/two-factor/verify-totp", code: totpCode(totpURI) });
    const cookie = cookieHeader(cookies);
    assert.equal((await harness.post("/sign-out", {}, { cookie, origin: ORIGIN })).status, 200);
    assert.equal((await harness.me(cookie)).status, 401);
  });

  for (const [label, shape] of [
    ["an empty copy after it", (name: string, value: string) => `${name}=${value}; ${name}=`],
    ["an opening quote and no closing one", (name: string, value: string) => `${name}="${value}Q`],
    ["another cookie before it", (name: string, value: string) => `theme=dark; ${name}=${value}`],
    ["another cookie before it and no space", (name: string, value: string) => `theme=dark;${name}=${value}`],
    ["a space before the equals sign", (name: string, value: string) => `${name} =${value}`],
  ] as const) {
    test(`a session cookie sent with ${label} still signs out`, async () => {
      const { cookies } = await harness.signIn({ path: "/two-factor/verify-totp", code: totpCode(totpURI) });
      const [name, value] = [...cookies].find(([cookie]) => cookie.endsWith("session_token")) ?? ["", ""];
      const sent = shape(name, value);
      assert.equal((await harness.me(sent)).status, 200);
      assert.equal((await harness.post("/sign-out", {}, { cookie: sent, origin: ORIGIN })).status, 200);
      assert.equal((await harness.me(cookieHeader(cookies))).status, 401);
    });
  }

  test("get-session with the session cookie returns the session", async () => {
    const { cookies } = await harness.signIn({ path: "/two-factor/verify-totp", code: totpCode(totpURI) });
    const response = await fetch(`${harness.api.baseUrl}/api/auth/get-session`, {
      headers: { cookie: cookieHeader(cookies) },
    });
    assert.equal((await response.json())?.user?.email, OWNER_EMAIL);
  });

  test("signing out everywhere ends every session", async () => {
    const one = await harness.signIn({ path: "/two-factor/verify-totp", code: totpCode(totpURI) });
    const two = await harness.signIn({ path: "/two-factor/verify-totp", code: totpCode(totpURI) });
    await signOutEverywhere(harness.scriptAuth, OWNER_EMAIL);
    assert.equal((await harness.me(cookieHeader(one.cookies))).status, 401);
    assert.equal((await harness.me(cookieHeader(two.cookies))).status, 401);
  });

  test("password guesses from one IP are rate limited", async () => {
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const response = await harness.post(
        "/sign-in/email",
        { email: OWNER_EMAIL, password: "wrong password guess" },
        { ip: "203.0.113.7" },
      );
      statuses.push(response.status);
    }
    assert.deepEqual(statuses, [401, 401, 401, 429]);
  });

  test("another account is refused even with a valid session", async () => {
    const context = await harness.scriptAuth.$context;
    const user = await context.internalAdapter.createUser(
      { email: "guest@example.com", name: "Guest", emailVerified: true },
      { method: "email-password" },
    );
    await context.internalAdapter.linkAccount({
      userId: user.id,
      providerId: "credential",
      accountId: user.id,
      password: await context.password.hash(OWNER_PASSWORD),
    });
    const signIn = await harness.post("/sign-in/email", { email: "guest@example.com", password: OWNER_PASSWORD });
    const response = await harness.me(cookieHeader(cookiesOf(signIn)));
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, "not_allowed");
  });
});

describe("requests without a sign-in cookie", () => {
  const calls: string[] = [];
  let harness: Awaited<ReturnType<typeof startAuthApi>>;
  before(async () => {
    harness = await startAuthApi(countingAdapter(memoryAdapter(emptyMemoryDb()), calls));
  });
  after(() => harness.api.close());

  for (const cookie of [undefined, "theme=dark"]) {
    test(`get Better Auth's own answers without the database (${cookie ?? "no cookies"})`, async () => {
      const settings = parseAuthConfig(authEnv(), [ORIGIN]);
      assert.ok("config" in settings);
      const alone = createAuth(settings.config, memoryAdapter(emptyMemoryDb()));
      calls.length = 0;
      for (const [method, path, body] of [
        ["GET", "/get-session", undefined],
        ["POST", "/sign-out", {}],
        ["POST", "/two-factor/verify-totp", { code: "123456" }],
        ["POST", "/two-factor/verify-backup-code", { code: "abcde-fghij" }],
      ] as const) {
        const init = {
          method,
          headers: {
            origin: ORIGIN,
            "x-forwarded-for": "198.51.100.252",
            "content-type": "application/json",
            ...(cookie ? { cookie } : {}),
          },
          body: body && JSON.stringify(body),
        };
        const expected = await alone.handler(new Request(`${ORIGIN}/api/auth${path}`, init));
        const actual = await fetch(`${harness.api.baseUrl}/api/auth${path}`, init);
        assert.equal(actual.status, expected.status, path);
        assert.deepEqual(await actual.json(), await expected.json(), path);
      }
      assert.deepEqual(calls, []);
    });
  }

  test("a wrong method or mount spelling is 404 without the database", async () => {
    calls.length = 0;
    for (const [method, path] of [
      ["POST", "/get-session"],
      ["GET", "/sign-out"],
      ["GET", "/two-factor/verify-totp"],
      ["GET", "/sign-in/email"],
    ]) {
      const response = await fetch(`${harness.api.baseUrl}/api/auth${path}`, { method, headers: { origin: ORIGIN } });
      assert.equal(response.status, 404, `${method} ${path}`);
    }
    const upper = await fetch(`${harness.api.baseUrl}/API/AUTH/get-session`, {
      headers: { origin: ORIGIN, cookie: "better-auth.session_token=x" },
    });
    assert.equal(upper.status, 404);
    assert.deepEqual(calls, []);
  });

  test("/api/me doesn't ask Better Auth without a session cookie", async () => {
    let lookups = 0;
    const auth = {
      options: { baseURL: "https://owner.example" },
      api: {
        getSession: async () => {
          lookups += 1;
          return null;
        },
      },
    } as unknown as Auth;
    const app = express().get("/me", createRequireOwner(() => auth, OWNER_EMAIL), (_request, response) => {
      response.end();
    });
    const api = await startApiServer(app);
    try {
      for (const cookie of ["theme=dark", "better-auth.session_token=x"]) {
        assert.equal((await fetch(`${api.baseUrl}/me`, { headers: { cookie } })).status, 401, cookie);
      }
      assert.equal(lookups, 0);
      await fetch(`${api.baseUrl}/me`, { headers: { cookie: "__Secure-better-auth.session_token=x" } });
      assert.equal(lookups, 1);
    } finally {
      await api.close();
    }
  });

  test("only the exact cookie names reach Better Auth", async () => {
    const site = "https://owner.example";
    const secureCalls: string[] = [];
    const secure = await startAuthApi(countingAdapter(memoryAdapter(emptyMemoryDb()), secureCalls), {
      ...authEnv(),
      APP_ORIGIN: site,
      BETTER_AUTH_URL: site,
    });
    try {
      const send = (path: string, cookie: string) => secure.post(path, { code: "123456" }, { cookie, origin: site });
      for (const [path, cookie] of [
        ["/sign-out", "better-auth.session_token=x"],
        ["/sign-out", "better-auth-session_token=x"],
        ["/sign-out", "__Secure-better-auth.two_factor=x"],
        ["/sign-out", "theme=__Secure-better-auth.session_token"],
        ["/sign-out", "__Secure-better-auth.session_token"],
        ["/two-factor/verify-totp", "better-auth.two_factor=x"],
      ]) {
        secureCalls.length = 0;
        await send(path, cookie);
        assert.deepEqual(secureCalls, [], cookie);
      }
      for (const [path, cookie] of [
        ["/sign-out", "__Secure-better-auth.session_token=x"],
        ["/two-factor/verify-totp", "__Secure-better-auth.two_factor=x"],
        ["/two-factor/verify-totp", "__Secure-better-auth.session_token=x"],
      ]) {
        secureCalls.length = 0;
        await send(path, cookie);
        assert.notDeepEqual(secureCalls, [], cookie);
      }
    } finally {
      await secure.api.close();
    }
  });

  test("never open a Postgres connection", async () => {
    const pool = createPool("postgres://unused@127.0.0.1:1/unused");
    let connects = 0;
    const connect = pool.connect.bind(pool) as (...args: unknown[]) => unknown;
    pool.connect = ((...args: unknown[]) => {
      connects += 1;
      return connect(...args);
    }) as typeof pool.connect;
    const postgres = await startAuthApi(pool);
    try {
      const me = await postgres.me();
      assert.equal(me.status, 401);
      assert.equal((await me.json()).code, "signed_out");
      assert.equal((await fetch(`${postgres.api.baseUrl}/api/auth/get-session`)).status, 200);
      assert.equal((await postgres.post("/sign-out", {})).status, 200);
      assert.equal((await postgres.post("/two-factor/verify-totp", { code: "123456" })).status, 401);
      assert.equal(connects, 0);
      // With the cookie the gate does reach Postgres, which is down here.
      const down = await postgres.me("better-auth.session_token=x");
      assert.equal(down.status, 503);
      assert.equal((await down.json()).code, "unavailable");
      assert.ok(connects > 0);
    } finally {
      await postgres.api.close();
      await pool.end();
    }
  });
});

describe("the two-factor session flag", () => {
  const db = emptyMemoryDb();
  let harness: Awaited<ReturnType<typeof startAuthApi>>;
  before(async () => {
    harness = await startAuthApi(memoryAdapter(db));
    await createOwner(harness.scriptAuth, OWNER_EMAIL, OWNER_PASSWORD);
  });
  after(() => harness.api.close());

  test("only a sign-in finished by a code sets it, even if set-up stops before signing everyone out", async () => {
    const before = await harness.post("/sign-in/email", { email: OWNER_EMAIL, password: OWNER_PASSWORD });
    const passwordOnly = cookieHeader(cookiesOf(before));
    const enrollment = await beginTotpEnrollment(harness.scriptAuth, OWNER_EMAIL, OWNER_PASSWORD);
    // finishTotpEnrollment without its final step: TOTP is on, old sessions remain.
    const verified = await harness.scriptAuth.api.verifyTOTP({
      headers: enrollment.headers,
      body: { code: totpCode(enrollment.totpURI) },
      returnHeaders: true,
    });
    const enrollmentSession = cookieHeader(cookiesOf(verified.headers));
    for (const cookie of [passwordOnly, enrollmentSession]) {
      const response = await harness.me(cookie);
      assert.equal(response.status, 403);
      assert.equal((await response.json()).code, "two_factor_required");
    }
    assert.ok(db.session.length > 0);
    assert.ok(db.session.every((session: { twoFactorVerified?: unknown }) => session.twoFactorVerified === false));

    const { cookies } = await harness.signIn({ path: "/two-factor/verify-totp", code: totpCode(enrollment.totpURI) });
    assert.equal((await harness.me(cookieHeader(cookies))).status, 200);
  });
});
