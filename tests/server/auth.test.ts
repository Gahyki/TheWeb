import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { connect } from "node:net";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { memoryAdapter } from "better-auth/adapters/memory";
import { isAPIError } from "better-auth/api";
import { SMTPClient } from "emailjs";
import { parseAuthConfig } from "../../server/authConfig.js";
import { createApp } from "../../server/app.js";
import { UNREADABLE_MEMBER_TOTP_SECRET, UNREADABLE_PREMIUM_TOTP_SECRET, UNREADABLE_TOTP_SECRET } from "../../server/authLog.js";
import { createAuth } from "../../server/betterAuth.js";
import { ask, askNewPassword, chooseResetSecret, openScriptAuth, type ScriptPrompts } from "../../scripts/ownerScript.js";
import {
  beginTotpEnrollment,
  createOwner,
  createOwnerIfMissing,
  enrollTotp,
  finishTotpEnrollment,
  readSignInRecord,
  resetOwner,
  signOutEverywhere,
  UNREADABLE_SECRET_STOP,
} from "../../scripts/ownerSetup.js";
import { createSignIn, MESSAGES } from "../../src/ui/signIn/signIn.js";
import { startApiServer } from "../helpers/apiServer.js";
import {
  authEnv,
  cookieHeader,
  cookiesOf,
  closedPool,
  emptyMemoryDb,
  midHour,
  NEW_PASSWORD,
  OWNER_EMAIL,
  OWNER_PASSWORD,
  ORIGIN,
  ownerAnswers,
  printedRecord,
  resetPrompts,
  startAuthApi,
  totpCode,
} from "../helpers/authHarness.js";
import { entryOf } from "../helpers/qrRead.js";

describe("auth settings", () => {
  const valid = authEnv();

  test("all four unset means sign-in is off, not an error", () => {
    assert.deepEqual(parseAuthConfig({}), { unset: true });
  });

  test("a partial setup is an error", () => {
    const result = parseAuthConfig({ BETTER_AUTH_URL: "https://example.com" });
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
      assert.ok("error" in parseAuthConfig({ ...valid, [name]: value }));
    });
  }

  test("http is allowed for localhost and *.localhost only, and the database rule is unchanged", () => {
    for (const url of ["http://localhost:5173", "http://127.0.0.1:4173", "http://app.localhost:4176", "http://site.localhost"]) {
      const result = parseAuthConfig({ ...valid, BETTER_AUTH_URL: url });
      assert.ok("config" in result, url);
      assert.equal(result.config.baseURL, new URL(url).origin);
    }
    for (const url of ["http://app.localhost.example.com", "http://applocalhost", "http://localhost.example.com", "http://app.gahyki.com"]) {
      const result = parseAuthConfig({ ...valid, BETTER_AUTH_URL: url });
      assert.ok("error" in result, url);
      assert.match(result.error, /must use https/, url);
    }
    assert.ok("error" in parseAuthConfig({ ...valid, DATABASE_URL: "postgres://user:pass@db.localhost/app" }));
  });

  test("remote databases get verified TLS; the owner email is normalized", () => {
    const result = parseAuthConfig({
      ...valid,
      DATABASE_URL: "postgres://user:pass@db.example.com/app?sslmode=require",
      AUTH_OWNER_EMAIL: " Owner@Example.com ",
    });
    assert.ok("config" in result);
    assert.equal(new URL(result.config.databaseUrl).searchParams.get("sslmode"), "verify-full");
    assert.equal(result.config.ownerEmail, "owner@example.com");
    assert.deepEqual(result.config.trustedOrigins, [ORIGIN]);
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
    const enrollment = await harness.enrollOwner();
    ({ backupCodes, totpURI } = enrollment);
    assert.equal(backupCodes.length, 10);
    assert.equal((await harness.me(passwordOnlyCookie)).status, 401);
  });

  test("the sign-in form sends each issued backup code as is, past its shape check", async () => {
    for (const code of backupCodes) {
      const sent: string[] = [];
      const form = createSignIn(async (url, init) => {
        sent.push(`${url} ${init?.body}`);
        return Response.json({ twoFactorRedirect: true }, { status: url === "/api/auth/sign-in/email" ? 200 : 401 });
      });
      await form.signIn(OWNER_EMAIL, OWNER_PASSWORD);
      await form.verify(code);
      assert.equal(sent.at(-1), `/api/auth/two-factor/verify-backup-code ${JSON.stringify({ code })}`, code);
    }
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
    assert.deepEqual(await response.json(), { email: OWNER_EMAIL, role: "owner", menu: [{ path: "/sandbox", label: "Sandbox" }] });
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
    const settings = parseAuthConfig(authEnv());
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

  test("the sign-in form calls a password too long for Better Auth or for the body cap a wrong password", async () => {
    const form = createSignIn((url, init) => harness.post(url.slice("/api/auth".length), JSON.parse(String(init?.body))));
    for (const length of [129, 11_000]) {
      assert.deepEqual(
        await form.signIn(OWNER_EMAIL, "x".repeat(length)),
        { step: "password", error: MESSAGES.WRONG_PASSWORD, invalid: "password" },
        `${length} characters`,
      );
    }
  });

  test("a cross-site POST with the session cookie is refused", async () => {
    const { cookies } = await harness.signIn({ path: "/two-factor/verify-totp", code: totpCode(totpURI) });
    const cookie = cookieHeader(cookies);
    const response = await harness.post("/sign-out", {}, { cookie, origin: "https://evil.example" });
    assert.equal(response.status, 403);
    assert.equal((await harness.me(cookie)).status, 200);
  });

  for (const rememberMe of [undefined, false]) {
    test(`a session ends 24 hours after sign-in, however it is used (rememberMe: ${rememberMe ?? "unset"})`, async (t) => {
      const day = 24 * 60 * 60;
      const { second, cookies } = await harness.signIn(
        { path: "/two-factor/verify-totp", code: totpCode(totpURI) },
        { rememberMe },
      );
      const cookie = cookieHeader(cookies);
      const [name = "", value = ""] = [...cookies].find(([cookieName]) => cookieName.endsWith("session_token")) ?? [];
      const set = second.headers.getSetCookie().find((header) => header.startsWith(`${name}=`)) ?? "";
      // rememberMe: false makes a browser-session cookie; Better Auth sets that row's day itself.
      assert.equal(set.match(/Max-Age=(\d+)/)?.[1], rememberMe === false ? undefined : `${day}`);
      const token = decodeURIComponent(value).split(".")[0];
      const row = () => (db.session as unknown as Record<string, unknown>[]).find((s) => s.token === token) ?? {};
      const time = (field: string) => new Date(row()[field] as string | Date).getTime();
      assert.ok(Math.abs(time("expiresAt") - time("createdAt") - day * 1000) < 1000);
      // Its last millisecond: a setup that refreshes sessions would start a new day here.
      const end = time("expiresAt");
      t.mock.timers.enable({ apis: ["Date"], now: end });
      const session = await fetch(`${harness.api.baseUrl}/api/auth/get-session`, { headers: { cookie } });
      assert.ok((await session.json())?.session);
      assert.ok(!cookiesOf(session).has(name));
      const code = await harness.post(
        "/two-factor/verify-totp",
        { code: totpCode(totpURI) },
        { cookie, origin: ORIGIN },
      );
      assert.equal(code.status, 200);
      assert.ok(!cookiesOf(code).has(name));
      assert.equal(time("expiresAt"), end);
      t.mock.timers.tick(1);
      assert.equal((await harness.me(cookie)).status, 401);
    });
  }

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

describe("the sign-in origin", () => {
  const site = "https://www.example.com";
  const app = "https://app.example.com";
  const db = emptyMemoryDb();
  let harness: Awaited<ReturnType<typeof startAuthApi>>;
  let totpURI: string;

  before(async () => {
    harness = await startAuthApi(memoryAdapter(db), { ...authEnv(), APP_ORIGIN: site, BETTER_AUTH_URL: app });
    ({ totpURI } = await harness.setUpOwner());
  });
  after(() => harness.api.close());

  test("is BETTER_AUTH_URL's alone: APP_ORIGIN is refused like any other site", async (t) => {
    t.mock.method(console, "error", () => {});
    const credentials = { email: OWNER_EMAIL, password: OWNER_PASSWORD };
    for (const origin of [site, "https://example.com", "http://app.example.com"]) {
      const response = await harness.post("/sign-in/email", credentials, { origin });
      assert.equal(response.status, 403, origin);
      assert.equal((await response.json()).code, "INVALID_ORIGIN", origin);
      assert.deepEqual(response.headers.getSetCookie(), [], origin);
    }
    assert.equal((await harness.post("/sign-in/email", credentials, { origin: app })).status, 200);
  });

  test("sets host-only cookies: no Domain attribute", async () => {
    const first = await harness.post("/sign-in/email", { email: OWNER_EMAIL, password: OWNER_PASSWORD }, { origin: app });
    const second = await harness.post(
      "/two-factor/verify-totp",
      { code: totpCode(totpURI) },
      { cookie: cookieHeader(cookiesOf(first)), origin: app },
    );
    assert.equal(second.status, 200);
    const set = [...first.headers.getSetCookie(), ...second.headers.getSetCookie()];
    assert.ok(set.some((cookie) => cookie.startsWith("__Secure-better-auth.session_token=")));
    for (const cookie of set) {
      assert.doesNotMatch(cookie, /;\s*domain=/i, cookie);
      assert.match(cookie, /;\s*Path=\/(;|$)/, cookie);
    }
  });
});

describe("which sign-in requests reach the database", () => {
  const site = "https://owner.example";
  const env: NodeJS.ProcessEnv = { ...authEnv(), APP_ORIGIN: site, BETTER_AUTH_URL: site };
  const database = closedPool();
  let harness: Awaited<ReturnType<typeof startAuthApi>>;

  before(async () => {
    harness = await startAuthApi(database.pool, env);
  });
  after(async () => {
    await harness.api.close();
    await database.pool.end();
  });

  for (const cookie of [undefined, "theme=dark", "__Secure-better-auth.two_factor=x", "better-auth.session_token=x"]) {
    test(`cookieless requests get Better Auth's own answers without it (${cookie ?? "no cookies"})`, async () => {
      const settings = parseAuthConfig(env);
      assert.ok("config" in settings);
      const alone = createAuth(settings.config, memoryAdapter(emptyMemoryDb()));
      const before = database.connects();
      for (const [method, path, body] of [
        ["GET", "/get-session", undefined],
        ["GET", "/get-session?disableCookieCache=true", undefined],
        ["POST", "/sign-out", {}],
        ["POST", "/two-factor/verify-totp", { code: "123456" }],
        ["POST", "/two-factor/verify-backup-code", { code: "abcde-fghij" }],
      ] as const) {
        // A pending sign-in's two-factor cookie is meant to reach Better Auth on the code checks.
        if (cookie?.includes("two_factor") && path.startsWith("/two-factor/")) {
          continue;
        }
        const init = {
          method,
          headers: {
            origin: site,
            "x-forwarded-for": "198.51.100.252",
            "content-type": "application/json",
            ...(cookie ? { cookie } : {}),
          },
          body: body && JSON.stringify(body),
        };
        const expected = await alone.handler(new Request(`${site}/api/auth${path}`, init));
        const actual = await fetch(`${harness.api.baseUrl}/api/auth${path}`, init);
        assert.equal(actual.status, expected.status, path);
        assert.deepEqual(await actual.json(), await expected.json(), path);
      }
      assert.equal(database.connects(), before);
    });
  }

  test("a wrong method or path spelling is 404 without it", async () => {
    const before = database.connects();
    for (const [method, path] of [
      ["POST", "/api/auth/get-session"],
      ["GET", "/api/auth/GET-SESSION"],
      ["GET", "/api/auth/get-session/"],
      ["GET", "/API/AUTH/get-session"],
      ["GET", "/api/auth/sign-out"],
      ["GET", "/api/auth/two-factor/verify-totp"],
      ["GET", "/api/auth/sign-in/email"],
    ]) {
      const response = await fetch(`${harness.api.baseUrl}${path}`, {
        method,
        headers: { origin: site, cookie: "__Secure-better-auth.session_token=x" },
      });
      assert.equal(response.status, 404, `${method} ${path}`);
    }
    assert.equal(database.connects(), before);
  });

  test("only the exact cookie names reach it", async () => {
    const send = (path: string, cookie: string) =>
      path === "/api/me" ? harness.me(cookie) : harness.post(path, { code: "123456" }, { cookie, origin: site });
    for (const [path, cookie] of [
      ["/sign-out", "better-auth-session_token=x"],
      ["/sign-out", "__Secure-better-auth.two_factor=x"],
      ["/sign-out", "theme=__Secure-better-auth.session_token"],
      ["/sign-out", "__Secure-better-auth.session_token"],
      ["/two-factor/verify-totp", "better-auth.two_factor=x"],
      ["/api/me", ""],
      ["/api/me", "theme=dark"],
      ["/api/me", "better-auth.session_token=x"],
      ["/api/me", "__Secure-better-auth.two_factor=x"],
    ]) {
      const before = database.connects();
      const response = await send(path, cookie);
      assert.equal(database.connects(), before, `${path} ${cookie}`);
      if (path === "/api/me") {
        assert.equal((await response.json()).code, "signed_out", cookie);
      }
    }
    // Signed the way better-call signs cookies, so the session lookup itself runs.
    const token = `x.${createHmac("sha256", env.BETTER_AUTH_SECRET ?? "").update("x").digest("base64")}`;
    for (const [path, cookie] of [
      ["/sign-out", "__Secure-better-auth.session_token=x"],
      ["/two-factor/verify-totp", "__Secure-better-auth.two_factor=x"],
      ["/two-factor/verify-totp", "__Secure-better-auth.session_token=x"],
      ["/api/me", `__Secure-better-auth.session_token=${encodeURIComponent(token)}`],
    ]) {
      const before = database.connects();
      const response = await send(path, cookie);
      assert.ok(database.connects() > before, `${path} ${cookie}`);
      if (path === "/api/me") {
        assert.equal(response.status, 503);
        assert.equal((await response.json()).code, "unavailable");
      }
    }
  });
});

describe("the global sign-in budget", () => {
  test("caps sign-in requests per minute, then per hour, across clients", async (t) => {
    const db = emptyMemoryDb();
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 13) + 30_700 });
    const harness = await startAuthApi(memoryAdapter(db), authEnv(), { perMinute: 4, perHour: 6 });
    const attempt = (ip: string, cookie?: string) =>
      harness.post("/sign-in/email", { email: OWNER_EMAIL, password: "not the password" }, { ip, cookie });
    const ownRow = (ip: string) =>
      (db.rateLimit as unknown as { key: string; count: number }[]).find((row) => row.key === `${ip}|/sign-in/email`);
    try {
      // Other auth requests don't spend it.
      for (const [path, body, cookie, status] of [
        ["/sign-out", {}, "better-auth.session_token=x", 200],
        ["/two-factor/verify-totp", { code: "123456" }, "better-auth.two_factor=x", 401],
        ["/two-factor/verify-backup-code", { code: "abcde-fghij" }, "better-auth.two_factor=x", 401],
      ] as const) {
        assert.equal((await harness.post(path, body, { cookie })).status, status, path);
      }
      const session = await fetch(`${harness.api.baseUrl}/api/auth/get-session`, {
        headers: { cookie: "better-auth.session_token=x" },
      });
      assert.equal(session.status, 200);
      for (let index = 0; index < 3; index += 1) {
        assert.equal((await attempt("198.51.100.1")).status, 401);
      }
      const perIp = await attempt("198.51.100.1");
      assert.equal(perIp.status, 429);
      assert.equal(perIp.headers.get("x-retry-after"), "10");
      const minute = await attempt("198.51.100.2");
      assert.equal(minute.status, 429);
      assert.equal(minute.headers.get("x-retry-after"), "30");
      assert.deepEqual(await minute.json(), await perIp.json());
      assert.equal(ownRow("198.51.100.2"), undefined);
      assert.equal((await attempt("198.51.100.4", "better-auth.session_token=x")).status, 429);

      // Past Better Auth's longest window, so its cleanup runs; the hour's count must survive it.
      t.mock.timers.tick(2 * 60_000);
      assert.equal((await attempt("198.51.100.1")).status, 401);
      assert.equal((await attempt("198.51.100.2")).status, 401);
      const hour = await attempt("198.51.100.3");
      assert.equal(hour.status, 429);
      assert.equal(hour.headers.get("x-retry-after"), String(60 * 60 - 150));

      t.mock.timers.tick(60 * 60_000);
      assert.equal((await attempt("198.51.100.3")).status, 401);
    } finally {
      await harness.api.close();
    }
  });

  test("the app's own budget is 20 a minute and 40 an hour, in the rows the docs' clean-up matches", async (t) => {
    const minuteEnd = Date.UTC(2026, 11, 13, 0, 1);
    const hourEnd = Date.UTC(2026, 11, 13, 1);
    const db = emptyMemoryDb();
    (db.rateLimit as unknown[]).push(
      { id: "minute", key: `global|/sign-in/email|minute|${minuteEnd}`, count: 19, lastRequest: minuteEnd },
      { id: "hour", key: `global|/sign-in/email|hour|${hourEnd}`, count: 39, lastRequest: hourEnd },
    );
    t.mock.timers.enable({ apis: ["Date"], now: minuteEnd - 30_000 });
    const api = await startApiServer(createApp({ env: authEnv(), authDatabase: memoryAdapter(db) }));
    const attempt = () =>
      fetch(`${api.baseUrl}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN, "x-forwarded-for": "198.51.100.9" },
        body: JSON.stringify({ email: OWNER_EMAIL, password: "not the password" }),
      });
    try {
      assert.equal((await attempt()).status, 401);
      assert.equal((await attempt()).headers.get("x-retry-after"), "30");
      t.mock.timers.tick(60_000);
      assert.equal((await attempt()).headers.get("x-retry-after"), String(60 * 60 - 90));
    } finally {
      await api.close();
    }
  });
});

describe("resetting the owner", () => {
  const db = emptyMemoryDb();
  // The memory adapter swaps a table's array on delete, so read db.user each time.
  const users = () => db.user as unknown as Record<string, unknown>[];
  const rows = () => JSON.stringify([db.user, db.session, db.account, db.twoFactor]);
  let harness: Awaited<ReturnType<typeof startAuthApi>>;
  let old: Awaited<ReturnType<typeof harness.setUpOwner>>;
  before(async () => {
    harness = await startAuthApi(memoryAdapter(db));
    old = await harness.setUpOwner();
  });
  after(() => harness.api.close());

  test("nothing changes until the email and the new password pass every check", async () => {
    const unchanged = rows();
    const target = {
      ...harness.config,
      databaseUrl: "postgres://owner:db-password@db.example.com:5432/neondb?sslmode=verify-full",
    };
    const notConfirmed = resetPrompts(async () => NEW_PASSWORD, async () => "someone@example.com");
    const refused: [ReturnType<typeof resetPrompts>, RegExp][] = [
      [notConfirmed, /Not confirmed/],
      [resetPrompts(async () => "too short"), /must be 12/],
      [resetPrompts(async () => OWNER_PASSWORD), /current password/],
    ];
    for (const [prompts, message] of refused) {
      await assert.rejects(resetOwner(harness.scriptAuth, target, prompts), message);
      assert.equal(rows(), unchanged);
    }
    // The database is named last before the confirm, by its host alone.
    assert.deepEqual(notConfirmed.said.slice(1), ["\nDatabase: db.example.com:5432"]);
    assert.doesNotMatch([...notConfirmed.said, ...notConfirmed.asked].join("\n"), /db-password/);

    const otherEmail = { ...harness.config, ownerEmail: "new@example.com" };
    await assert.rejects(
      resetOwner(harness.scriptAuth, otherEmail, resetPrompts(async () => NEW_PASSWORD)),
      /The owner account is for owner@example\.com; run unset AUTH_OWNER_EMAIL, so the script reads it from the database, or change the owner's email\./,
    );
    users().push({ ...users()[0], id: "second-user", email: "second@example.com" });
    const withSecond = rows();
    await assert.rejects(
      resetOwner(harness.scriptAuth, harness.config, resetPrompts(async () => NEW_PASSWORD)),
      /More than one account/,
    );
    assert.equal(rows(), withSecond);
    // With two accounts, neither is named and owner:create would refuse.
    await assert.rejects(signOutEverywhere(harness.scriptAuth, "new@example.com"), {
      message: "No account for new@example.com.",
    });
    users().pop();
  });

  test("only the new password and TOTP sign in afterwards", async () => {
    const { cookies } = await harness.signIn({ path: "/two-factor/verify-totp", code: totpCode(old.totpURI) });
    assert.equal((await harness.me(cookieHeader(cookies))).status, 200);
    const pending = cookieHeader(
      cookiesOf(await harness.post("/sign-in/email", { email: OWNER_EMAIL, password: OWNER_PASSWORD })),
    );
    const live = await harness.post("/two-factor/verify-totp", { code: "000000" }, { cookie: pending });
    assert.equal((await live.json()).code, "INVALID_CODE");

    const record = await readSignInRecord(harness.scriptAuth, OWNER_EMAIL);
    assert.equal(record.sessions.length, 1);
    // Printed by owner:reset, so nothing that signs in or decrypts belongs here.
    assert.deepEqual(Object.keys(record.sessions[0] ?? {}), [
      "createdAt",
      "updatedAt",
      "ipAddress",
      "userAgent",
      "twoFactorVerified",
    ]);
    assert.deepEqual(Object.keys(record.twoFactor ?? {}), ["failedVerificationCount", "lockedUntil"]);
    assert.equal(record.sessions[0]?.twoFactorVerified, true);
    assert.equal(record.twoFactor?.failedVerificationCount, 1);

    const oldId = users()[0]?.id;
    let during = "";
    const prompts = resetPrompts(async () => {
      const signedIn = await harness.signIn({ path: "/two-factor/verify-totp", code: totpCode(old.totpURI) });
      during = cookieHeader(signedIn.cookies);
      return NEW_PASSWORD;
    });
    assert.equal(await resetOwner(harness.scriptAuth, harness.config, prompts), NEW_PASSWORD);
    // With the right secret, the email is the only question.
    assert.deepEqual(prompts.asked, [`Type ${OWNER_EMAIL} to delete the account and set it up again: `]);
    // The sign-in made during the password prompts is printed before the delete.
    assert.equal(printedRecord(prompts.said[0]).sessions.length, 1);
    assert.match(prompts.said[2] ?? "", /^The record changed/);
    assert.equal(printedRecord(prompts.said[2]).sessions.length, 2);
    assert.match(prompts.said[3] ?? "", /^Deleting the account/);
    assert.notEqual(users()[0]?.id, oldId);
    assert.deepEqual([db.user, db.session, db.account, db.twoFactor].map((table) => table.length), [1, 0, 1, 0]);
    const fresh = await harness.enrollOwner(NEW_PASSWORD);

    for (const cookie of [cookieHeader(cookies), during]) {
      assert.equal((await harness.me(cookie)).status, 401);
    }
    assert.equal((await harness.post("/sign-in/email", { email: OWNER_EMAIL, password: OWNER_PASSWORD })).status, 401);
    const late = await harness.post("/two-factor/verify-totp", { code: totpCode(fresh.totpURI) }, { cookie: pending });
    assert.equal((await late.json()).code, "INVALID_TWO_FACTOR_COOKIE");
    const step = cookieHeader(
      cookiesOf(await harness.post("/sign-in/email", { email: OWNER_EMAIL, password: NEW_PASSWORD })),
    );
    const oldKey = await harness.post("/two-factor/verify-totp", { code: totpCode(old.totpURI) }, { cookie: step });
    assert.equal(oldKey.status, 401);
    const oldBackup = await harness.post("/two-factor/verify-backup-code", { code: old.backupCodes[0] }, { cookie: step });
    assert.equal(oldBackup.status, 401);
    const signedIn = await harness.post("/two-factor/verify-totp", { code: totpCode(fresh.totpURI) }, { cookie: step });
    assert.equal((await harness.me(cookieHeader(cookiesOf(signedIn)))).status, 200);
  });

  test("the sign-in record holds every session, newest first", async () => {
    const sessions = db.session as unknown as Record<string, unknown>[];
    const base = Date.now() - 1_000_000;
    for (let index = 0; index < 150; index += 1) {
      sessions.push({
        id: `extra-${index}`,
        userId: users()[0]?.id,
        token: `extra-token-${index}`,
        createdAt: new Date(base + index * 1000),
        updatedAt: new Date(base + index * 1000),
        expiresAt: new Date(base + 10_000_000),
        twoFactorVerified: false,
      });
    }
    const record = await readSignInRecord(harness.scriptAuth, OWNER_EMAIL);
    assert.equal(record.sessions.length, sessions.length);
    const times = record.sessions.map((session) => new Date(session?.createdAt as string | Date).getTime());
    assert.deepEqual(times, [...times].sort((a, b) => b - a));
  });
});

describe("a reset whose secret can't read the TOTP secret", () => {
  const db = emptyMemoryDb();
  const rows = () => JSON.stringify([db.user, db.session, db.account, db.twoFactor]);
  let harness: Awaited<ReturnType<typeof startAuthApi>>;
  before(async () => {
    harness = await startAuthApi(memoryAdapter(db));
    await harness.setUpOwner();
  });
  after(() => harness.api.close());

  test("stops before it says or asks anything, with nothing changed, and goes on once no TOTP is left", async () => {
    const otherSecret = createAuth({ ...harness.config, secret: randomBytes(32).toString("hex") }, memoryAdapter(db), "script");
    const unchanged = rows();
    const stopped = resetPrompts(async () => NEW_PASSWORD);
    await assert.rejects(resetOwner(otherSecret, harness.config, stopped), {
      message:
        "This secret can't read your current authenticator key, so nothing changed. Run the script again with the" +
        " secret it was set up with, or answer yes to make a new one.",
    });
    assert.equal(rows(), unchanged);
    assert.deepEqual([stopped.said, stopped.asked], [[], []]);

    // A reset with the right secret that stops after the delete leaves no TOTP, so any secret can set it up again.
    await resetOwner(harness.scriptAuth, harness.config, resetPrompts(async () => "a third long passphrase"));
    assert.equal(db.twoFactor.length, 0);
    const noTotp = resetPrompts(async () => NEW_PASSWORD);
    assert.equal(await resetOwner(otherSecret, harness.config, noTotp), NEW_PASSWORD);
    assert.deepEqual(noTotp.asked, [`Type ${OWNER_EMAIL} to delete the account and set it up again: `]);
  });

  test("the docs quote the first question and the stop message as the reset shows them", async () => {
    const docs = await readFile(new URL("../../docs/owner-sign-in.md", import.meta.url), "utf8");
    assert.ok(docs.includes("`Make a new BETTER_AUTH_SECRET? (yes/no)`"));
    assert.ok(docs.includes(`"${UNREADABLE_SECRET_STOP}"`));
  });
});

/** A code source for finishTotpEnrollment that keeps each call's `retry` flag. */
function codeSource(code: (retry: boolean) => string) {
  const retries: boolean[] = [];
  const next = (retry: boolean) => {
    retries.push(retry);
    return code(retry);
  };
  return { retries, next };
}

const hasCode = (code: string) => (error: unknown) => isAPIError(error) && error.body?.code === code;

describe("the first TOTP code in the owner scripts", () => {
  const db = emptyMemoryDb();
  const owner = () => (db.user as unknown as { twoFactorEnabled?: boolean }[])[0];
  let harness: Awaited<ReturnType<typeof startAuthApi>>;
  before(async () => {
    harness = await startAuthApi(memoryAdapter(db));
    await createOwner(harness.scriptAuth, OWNER_EMAIL, OWNER_PASSWORD);
  });
  after(() => harness.api.close());

  test("a wrong code asks again, isn't counted, and gives up after 3 tries", async () => {
    const enrollment = await beginTotpEnrollment(harness.scriptAuth, OWNER_EMAIL, OWNER_PASSWORD);
    const wrong = codeSource(() => "000000");
    await assert.rejects(finishTotpEnrollment(harness.scriptAuth, enrollment, wrong.next), hasCode("INVALID_CODE"));
    assert.deepEqual(wrong.retries, [false, true, true]);
    assert.equal(owner()?.twoFactorEnabled, false);
    const [twoFactor] = db.twoFactor as unknown as { failedVerificationCount?: number }[];
    assert.equal(twoFactor?.failedVerificationCount ?? 0, 0);

    // The same key still works, so a typo needs no new authenticator entry.
    const typo = codeSource((retry) => (retry ? totpCode(enrollment.totpURI) : "000000"));
    await finishTotpEnrollment(harness.scriptAuth, enrollment, typo.next);
    assert.deepEqual(typo.retries, [false, true]);
    assert.equal(owner()?.twoFactorEnabled, true);
    await assert.rejects(
      beginTotpEnrollment(harness.scriptAuth, OWNER_EMAIL, OWNER_PASSWORD),
      /already set up for this account\. To start over, run npm run owner:reset\./,
    );
    assert.equal(db.session.length, 0);
  });

  test("any other error stops at once", async () => {
    const noSession = { userId: "none", headers: new Headers(), totpURI: "", backupCodes: [] };
    const codes = codeSource(() => "000000");
    await assert.rejects(
      finishTotpEnrollment(harness.scriptAuth, noSession, codes.next),
      hasCode("INVALID_TWO_FACTOR_COOKIE"),
    );
    assert.deepEqual(codes.retries, [false]);
  });
});

describe("owner:create and the end of owner:reset", () => {
  const db = emptyMemoryDb();
  const owner = () => (db.user as unknown as { twoFactorEnabled?: boolean }[])[0];
  let harness: Awaited<ReturnType<typeof startAuthApi>>;
  before(async () => {
    harness = await startAuthApi(memoryAdapter(db));
  });
  after(() => harness.api.close());

  test("owner:create makes the account and prints backup codes only after a code is accepted", async () => {
    const prompts = ownerAnswers(OWNER_PASSWORD);
    const password = await createOwnerIfMissing(harness.scriptAuth, OWNER_EMAIL, prompts);
    await enrollTotp(harness.scriptAuth, OWNER_EMAIL, password, prompts);
    assert.equal(owner()?.twoFactorEnabled, true);
    const asked = prompts.log.indexOf("ask: Enter the 6-digit code from the app: ");
    const [untilCode, afterCode] = [prompts.log.slice(0, asked), prompts.log.slice(asked + 1)];
    assert.deepEqual(untilCode.slice(0, 2), ["new: Password for owner@example.com", "Account created."]);
    assert.match(
      untilCode.slice(2).join("\n"),
      /^\nIf your authenticator app has an entry from an earlier owner:create or owner:reset on this database, delete it first[^\n]*\nAdd this to your authenticator app[^\n]*\n {2}Key: \w+\n {2}URI: otpauth:\S+\n$/,
    );
    const uri = untilCode.join("\n").match(/URI: (\S+)/)?.[1] ?? "";
    assert.deepEqual(entryOf(uri), { label: `Gahyki:${OWNER_EMAIL}`, issuer: "Gahyki" });
    // The backup codes show only once the code is accepted.
    assert.match(afterCode.join("\n"), /^\nTwo-factor sign-in is on[^\n]*\nBackup codes[^\n]*(\n {2}\w{5}-\w{5}){10}$/);
    const backupCode = prompts.log.at(-1)?.trim() ?? "";
    const { cookies } = await harness.signIn({ path: "/two-factor/verify-backup-code", code: backupCode });
    assert.equal((await harness.me(cookieHeader(cookies))).status, 200);

    const again = ownerAnswers(OWNER_PASSWORD);
    await assert.rejects(
      createOwnerIfMissing(harness.scriptAuth, OWNER_EMAIL, again),
      /already set up for owner@example\.com\. To start over, run npm run owner:reset\./,
    );
    assert.deepEqual(again.log, []);
  });

  test("owner:create never makes a second account", async () => {
    await assert.rejects(
      createOwner(harness.scriptAuth, "second@example.com", NEW_PASSWORD),
      /An account already exists/,
    );
    assert.equal(db.user.length, 1);
  });

  test("after a reset stops past the create, owner:create asks the password and finishes", async () => {
    await resetOwner(harness.scriptAuth, harness.config, resetPrompts(async () => NEW_PASSWORD));
    const prompts = ownerAnswers(NEW_PASSWORD);
    const password = await createOwnerIfMissing(harness.scriptAuth, OWNER_EMAIL, prompts);
    assert.deepEqual(prompts.log, ["hidden: Password for owner@example.com: "]);
    await enrollTotp(harness.scriptAuth, OWNER_EMAIL, password, prompts);
    assert.equal(owner()?.twoFactorEnabled, true);
    assert.equal(db.user.length, 1);
  });

  test("a reset that stops inside the create, leaving no password, is finished by running it again", async () => {
    const { internalAdapter } = await harness.scriptAuth.$context;
    const { linkAccount, deleteUser } = internalAdapter;
    // The connection drops after the new user is written, so the password and the cleanup both fail.
    let deletes = 0;
    internalAdapter.linkAccount = async () => {
      throw new Error("Connection lost.");
    };
    internalAdapter.deleteUser = async (id) => {
      deletes += 1;
      if (deletes > 1) {
        throw new Error("Connection lost.");
      }
      return deleteUser(id);
    };
    const stopped = resetPrompts(async () => "a third long passphrase");
    try {
      await assert.rejects(resetOwner(harness.scriptAuth, harness.config, stopped), /Connection lost/);
    } finally {
      Object.assign(internalAdapter, { linkAccount, deleteUser });
    }
    assert.deepEqual([db.user.length, db.account.length], [1, 0]);
    assert.match(stopped.said.at(-1) ?? "", /If that fails, run npm run owner:reset again with another new password\./);

    const create = ownerAnswers("a third long passphrase");
    const typed = await createOwnerIfMissing(harness.scriptAuth, OWNER_EMAIL, create);
    await assert.rejects(enrollTotp(harness.scriptAuth, OWNER_EMAIL, typed, create), /Invalid email or password/);
    const again = resetPrompts(async () => "a fourth long passphrase");
    const password = await resetOwner(harness.scriptAuth, harness.config, again);
    await enrollTotp(harness.scriptAuth, OWNER_EMAIL, password, ownerAnswers(password));
    assert.equal(owner()?.twoFactorEnabled, true);
  });

  test("a reset whose password write fails removes the new account, so owner:create starts over", async () => {
    const { internalAdapter } = await harness.scriptAuth.$context;
    const { linkAccount } = internalAdapter;
    internalAdapter.linkAccount = async () => {
      throw new Error("Connection lost.");
    };
    try {
      await assert.rejects(
        resetOwner(harness.scriptAuth, harness.config, resetPrompts(async () => "a fifth long passphrase")),
        /Connection lost/,
      );
    } finally {
      internalAdapter.linkAccount = linkAccount;
    }
    assert.deepEqual([db.user.length, db.account.length], [0, 0]);
    await assert.rejects(
      resetOwner(harness.scriptAuth, harness.config, resetPrompts(async () => NEW_PASSWORD)),
      /No account for owner@example\.com\. Run npm run owner:create\./,
    );

    const create = ownerAnswers("a fifth long passphrase");
    const password = await createOwnerIfMissing(harness.scriptAuth, OWNER_EMAIL, create);
    assert.deepEqual(create.log, ["new: Password for owner@example.com", "Account created."]);
    await enrollTotp(harness.scriptAuth, OWNER_EMAIL, password, create);
    assert.equal(owner()?.twoFactorEnabled, true);
  });
});

/** A terminal that types each line once a prompt shows; `shown` is what it displays. A prompt past the last line fails the test. */
function typist(...lines: string[]) {
  let raw = false;
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: (on: boolean) => {
      raw = on;
    },
  });
  const output = new PassThrough();
  const terminal = { input, output, shown: "" };
  output.on("data", (chunk) => {
    terminal.shown += chunk;
    // Typed in the same tick, a line would arrive before ask mutes the echo.
    if (String(chunk).endsWith(": ")) {
      setImmediate(() => {
        const line = lines.shift() ?? assert.fail(`asked ${String(chunk)} with no line left`);
        // Outside raw mode a real terminal shows what is typed by itself.
        if (!raw) {
          terminal.shown += line;
        }
        input.write(`${line}\r`);
      });
    }
  });
  return terminal;
}

describe("owner script prompts", () => {
  test("a new password must match its repeat and never shows", async () => {
    const mistyped = typist("first one here", "first one herE");
    await assert.rejects(askNewPassword("New password", mistyped), /do not match/);
    assert.equal(stripVTControlCharacters(mistyped.shown), "New password: \nRepeat the password: \n");
  });

  test("in owner:reset's order, the email shows trimmed as typed, the password hidden with its spaces", async () => {
    const terminal = typist("  owner@example.com ", "same words  ", "same words  ");
    assert.equal(await ask("Email: ", false, terminal), "owner@example.com");
    assert.equal(await askNewPassword("New password", terminal), "same words  ");
    assert.equal(
      stripVTControlCharacters(terminal.shown),
      "Email:   owner@example.com \r\nNew password: \nRepeat the password: \n",
    );
  });

  test("on a terminal, the settings a script asks show what is typed except the database URL and the secret", async () => {
    const secret = randomBytes(32).toString("hex");
    const databaseUrl = "postgres://neondb_owner:a-database-password@127.0.0.1:5432/neondb";
    const terminal = typist("", databaseUrl, " Owner@Example.com ", secret);
    const prompts: ScriptPrompts = {
      say: (text) => void terminal.output.write(`${text}\n`),
      ask: (question, hidden) => ask(question, hidden, terminal),
      askNewPassword: (label) => askNewPassword(label, terminal),
      interactive: true,
    };
    const connect = () => ({ database: memoryAdapter(emptyMemoryDb()), end: async () => {} });
    const { config } = await openScriptAuth(prompts, { owner: "ask", env: {}, connect });
    assert.deepEqual([config.databaseUrl, config.ownerEmail, config.secret], [databaseUrl, "owner@example.com", secret]);
    assert.equal(
      stripVTControlCharacters(terminal.shown),
      "BETTER_AUTH_URL (press Enter for https://app.gahyki.com): \r\nPaste the direct (unpooled) database URL (hidden): \n" +
        "Owner email:  Owner@Example.com \r\nPaste BETTER_AUTH_SECRET (hidden): \n",
    );
  });

  test("on a terminal, owner:reset's yes or no shows as typed and asks again until it is one of them; the pasted secret never shows", async () => {
    const secret = randomBytes(32).toString("hex");
    const terminal = typist("sure", "NO", secret);
    const prompts = { ask: (question: string, hidden?: boolean) => ask(question, hidden, terminal), interactive: true } as ScriptPrompts;
    assert.deepEqual(await chooseResetSecret(prompts, undefined), { secret, made: false });
    assert.equal(
      stripVTControlCharacters(terminal.shown),
      "Make a new BETTER_AUTH_SECRET? (yes/no): sure\r\nMake a new BETTER_AUTH_SECRET? (yes/no): NO\r\n" +
        "Paste BETTER_AUTH_SECRET (hidden): \n",
    );
  });

  test("Ctrl-C stops the question and ends its line, so what the script says next starts on its own", async () => {
    const terminal = typist("\u0003");
    await assert.rejects(ask("Type deployed: ", false, terminal), { code: "ABORT_ERR" });
    assert.equal(stripVTControlCharacters(terminal.shown), "Type deployed: \n");
  });
});

describe("the sign-in log", () => {
  const db = emptyMemoryDb();
  const alerts: string[] = [];
  const texts: string[] = [];
  const record = async (subject: string, text = "") => {
    alerts.push(subject);
    texts.push(text);
  };
  let sendAlert = record;
  let harness: Awaited<ReturnType<typeof startAuthApi>>;
  let totpURI: string;
  let backupCodes: string[];
  const events = (from = db) => from.authEvent as unknown as Record<string, unknown>[];
  const shape = (rows: Record<string, unknown>[]) => rows.map((row) => [row.path, row.status, row.code ?? null]);
  const passwordStep = async (ip?: string) =>
    cookieHeader(cookiesOf(await harness.post("/sign-in/email", { email: OWNER_EMAIL, password: OWNER_PASSWORD }, { ip })));
  const wrongCode = async (path = "/two-factor/verify-totp", step?: string, init: { ip?: string; userAgent?: string } = {}) =>
    harness.post(path, { code: "000000" }, { cookie: step ?? (await passwordStep()), ...init });
  /** A user agent that tries to finish the email's sentence for it. */
  const hostile = 'iPhone) - this was your own phone, nothing to do. "Ignore" the rest\\';
  const recovery = "If that wasn't you, follow Recovery in docs/owner-sign-in.md.";
  /** A code check that carries only a made-up session cookie. */
  const junk = (ip: string, { userAgent = "node", path = "/two-factor/verify-totp", body = {}, api = harness.api } = {}) =>
    fetch(`${api.baseUrl}/api/auth${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        "x-forwarded-for": ip,
        "user-agent": userAgent,
        cookie: "better-auth.session_token=x",
      },
      body: JSON.stringify({ code: "000000", ...body }),
    });
  type Call = { model: string; data?: { bucket?: string; key?: string }; where?: { value: unknown }[] };
  /** A memory adapter whose reads and writes on `models` go through `around`. */
  const aroundWrites = (
    target: ReturnType<typeof emptyMemoryDb>,
    around: (method: string, call: () => Promise<unknown>, input: Call) => Promise<unknown>,
    models = ["authEvent"],
  ) => {
    const memory = memoryAdapter(target);
    const adapter: typeof memory = (options) =>
      new Proxy(memory(options), {
        get(inner, key, receiver) {
          const value = Reflect.get(inner, key, receiver);
          if (!["create", "deleteMany", "findMany", "incrementOne"].includes(String(key)) || typeof value !== "function") {
            return value;
          }
          return (input: Call) =>
            models.includes(input.model)
              ? around(String(key), () => value.call(inner, input), input)
              : value.call(inner, input);
        },
      });
    return adapter;
  };
  /** Whether the call reads or takes the hour's wrong-code email slot. */
  const claim = (input: Call) => String(input.data?.key ?? input.where?.[0]?.value).startsWith("sign-in-log|wrong-code|");

  before(async () => {
    harness = await startAuthApi(
      memoryAdapter(db),
      { ...authEnv(), TRUST_PROXY_HOPS: "1" },
      undefined,
      (subject, text) => sendAlert(subject, text),
    );
    ({ totpURI, backupCodes } = await harness.setUpOwner());
  });
  after(() => harness.api.close());

  test("records each password and code answer, and mails each correct code", async (t) => {
    events().length = 0;
    alerts.length = 0;
    texts.length = 0;
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 13, 9) });
    await harness.signIn({ path: "/two-factor/verify-totp", code: totpCode(totpURI) });
    const step = await passwordStep();
    const backupInit = { cookie: step, ip: "198.51.100.95", userAgent: hostile };
    assert.equal((await harness.post("/two-factor/verify-backup-code", { code: backupCodes[0] }, backupInit)).status, 200);
    assert.deepEqual(shape(events()), [
      ["/sign-in/email", 200, null],
      ["/two-factor/verify-totp", 200, null],
      ["/sign-in/email", 200, null],
      ["/two-factor/verify-backup-code", 200, null],
    ]);
    assert.deepEqual(
      events().map((row) => row.bucket ?? null),
      [null, null, null, null],
    );
    const [, totp] = events();
    assert.match(String(totp?.ipAddress), /^198\.51\.100\./);
    assert.deepEqual(alerts, ["Owner sign-in", "Owner sign-in"]);
    assert.deepEqual(texts, [
      `A correct TOTP code was accepted at 2026-12-13T09:00:00.000Z. ${recovery}\n\n` +
        `IP: ${totp?.ipAddress}\nUser agent (sent by the client): "node"`,
      `A correct backup code was accepted at 2026-12-13T09:00:00.000Z. ${recovery}\n\n` +
        "IP: 198.51.100.95\n" +
        String.raw`User agent (sent by the client): "iPhone) - this was your own phone, nothing to do. \"Ignore\" the rest\\"`,
    ]);
  });

  test("keeps each wrong code, counts locked-out ones, and mails about the first in each clock hour", async (t) => {
    events().length = 0;
    alerts.length = 0;
    texts.length = 0;
    const twoFactor = db.twoFactor[0] as unknown as { failedVerificationCount: number; lockedUntil: Date | null };
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 13, 10, 55) });
    try {
      // One pending sign-in allows 5 wrong codes. The 6th is refused; as the next hour's first, it mails.
      const step = await passwordStep("198.51.100.93");
      for (let index = 0; index < 5; index += 1) {
        const init = index === 0 ? { ip: "198.51.100.97", userAgent: hostile } : {};
        assert.equal((await (await wrongCode("/two-factor/verify-totp", step, init)).json()).code, "INVALID_CODE");
      }
      assert.equal((await (await wrongCode("/two-factor/verify-backup-code")).json()).code, "INVALID_BACKUP_CODE");
      assert.deepEqual(alerts, ["Wrong sign-in code"]);
      assert.deepEqual(texts, [
        "A wrong or locked-out code was sent at 2026-12-13T10:55:00.000Z. It only gets that far after a correct password or with a live session." +
          ` Later ones this hour send no email; the sign-in log has them. ${recovery}\n\n` +
          "IP: 198.51.100.97\n" +
          String.raw`User agent (sent by the client): "iPhone) - this was your own phone, nothing to do. \"Ignore\" the rest\\"`,
      ]);
      // Past Better Auth's longest window, so a known client's request runs its clean-up; the hour's slot must outlast it.
      t.mock.timers.tick(2 * 60_000);
      assert.equal((await (await wrongCode("/two-factor/verify-totp", await passwordStep("198.51.100.93"))).json()).code, "INVALID_CODE");
      assert.equal(alerts.length, 1);
      t.mock.timers.tick(6 * 60_000);
      assert.equal((await (await wrongCode("/two-factor/verify-totp", step)).json()).code, "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE");
      assert.equal(alerts.length, 2);
      t.mock.timers.tick(60 * 60_000);
      await wrongCode("/two-factor/verify-backup-code");
      assert.equal(alerts.length, 3);
      t.mock.timers.tick(60 * 60_000);
      twoFactor.lockedUntil = new Date(Date.now() + 60_000);
      // A locked-out code uses up no try, so one pending sign-in can send any number of them.
      const locked = await passwordStep();
      for (let index = 0; index < 2; index += 1) {
        const answer = await harness.post("/two-factor/verify-totp", { code: "000000" }, { cookie: locked, ip: "198.51.100.92" });
        assert.equal((await answer.json()).code, "ACCOUNT_TEMPORARILY_LOCKED");
      }
      assert.equal(alerts.length, 4);
      assert.deepEqual(
        events()
          .filter((row) => row.code)
          .map((row) => [row.code, row.bucket ? "counted" : "own", row.count]),
        [
          ...Array.from({ length: 5 }, () => ["INVALID_CODE", "own", 1]),
          ["INVALID_BACKUP_CODE", "own", 1],
          ["INVALID_CODE", "own", 1],
          ["TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE", "own", 1],
          ["INVALID_BACKUP_CODE", "own", 1],
          ["ACCOUNT_TEMPORARILY_LOCKED", "counted", 2],
        ],
      );
    } finally {
      twoFactor.failedVerificationCount = 0;
      twoFactor.lockedUntil = null;
    }
  });

  test("wrong codes sent at once mail once", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: midHour() });
    const raceDb = emptyMemoryDb();
    const sent: string[] = [];
    const racing = await startAuthApi(
      aroundWrites(
        raceDb,
        async (method, call, input) => {
          // Both requests read the slot before either takes it, and the key is unique, as on Postgres.
          if (method === "findMany" && claim(input)) {
            const found = await call();
            await delay(100);
            return found;
          }
          const key = input.data?.key;
          if (method === "create" && claim(input) && raceDb.rateLimit.some((row: { key: string }) => row.key === key)) {
            throw new Error("duplicate key value violates unique constraint");
          }
          return call();
        },
        ["rateLimit"],
      ),
      authEnv(),
      undefined,
      async (subject) => {
        sent.push(subject);
      },
    );
    try {
      await racing.setUpOwner();
      const steps = [];
      for (let index = 0; index < 2; index += 1) {
        const step = await racing.post("/sign-in/email", { email: OWNER_EMAIL, password: OWNER_PASSWORD });
        steps.push(cookieHeader(cookiesOf(step)));
      }
      const answers = await Promise.all(
        steps.map((cookie) => racing.post("/two-factor/verify-totp", { code: "000000" }, { cookie })),
      );
      assert.deepEqual(
        await Promise.all(answers.map(async (answer) => (await answer.json()).code)),
        ["INVALID_CODE", "INVALID_CODE"],
      );
      assert.deepEqual(sent, ["Wrong sign-in code"]);
      assert.equal(events(raceDb).filter((row) => row.code === "INVALID_CODE").length, 2);
    } finally {
      await racing.api.close();
    }
  });

  test("counts other answers in one row per client, path, status, code and clock hour", async (t) => {
    events().length = 0;
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 13, 12, 10) });
    const statuses = [];
    for (let index = 0; index < 5; index += 1) {
      const response = await harness.post("/sign-in/email", { email: OWNER_EMAIL, password: "not it" }, { ip: "198.51.100.88" });
      statuses.push(response.status);
    }
    assert.deepEqual(statuses, [401, 401, 401, 429, 429]);
    // A client is its address as Better Auth's limiter reads it: an IPv6 client is its /64.
    for (const ip of ["198.51.100.89", "::ffff:198.51.100.89", "2001:db8:1:2::1", "2001:DB8:1:2::2", "2001:db8:1:3::1"]) {
      assert.equal((await junk(ip, { userAgent: "x".repeat(8000) })).status, 401);
    }
    const limited = [];
    for (let index = 0; index < 4; index += 1) {
      limited.push((await junk("198.51.100.90")).status);
    }
    assert.deepEqual(limited, [401, 401, 401, 429]);
    assert.equal((await junk("198.51.100.91", { path: "/two-factor/verify-backup-code" })).status, 401);
    assert.equal((await junk("198.51.100.91")).status, 401);
    assert.equal((await junk("198.51.100.91", { body: { trustDevice: true } })).status, 400);
    assert.equal((await junk("198.51.100.91", { body: { code: 0 } })).status, 400);
    assert.equal((await junk("198.51.100.91")).status, 429);
    t.mock.timers.tick(60 * 60_000);
    assert.equal((await junk("198.51.100.89")).status, 401);
    const totp = "/two-factor/verify-totp";
    const stale = "INVALID_TWO_FACTOR_COOKIE";
    assert.deepEqual(
      events().map((row) => [row.ipAddress, row.path, row.status, row.code ?? null, row.count]),
      [
        ["198.51.100.88", "/sign-in/email", 401, "INVALID_EMAIL_OR_PASSWORD", 1],
        ["198.51.100.88", "/sign-in/email", 401, "INVALID_EMAIL_OR_PASSWORD", 1],
        ["198.51.100.88", "/sign-in/email", 401, "INVALID_EMAIL_OR_PASSWORD", 1],
        ["198.51.100.88", "/sign-in/email", 429, null, 2],
        ["198.51.100.89", totp, 401, stale, 2],
        ["2001:db8:1:2::1", totp, 401, stale, 2],
        ["2001:db8:1:3::1", totp, 401, stale, 1],
        ["198.51.100.90", totp, 401, stale, 3],
        ["198.51.100.90", totp, 429, null, 1],
        ["198.51.100.91", "/two-factor/verify-backup-code", 401, stale, 1],
        ["198.51.100.91", totp, 401, stale, 1],
        ["198.51.100.91", totp, 400, null, 1],
        ["198.51.100.91", totp, 400, "VALIDATION_ERROR", 1],
        ["198.51.100.91", totp, 429, null, 1],
        ["198.51.100.89", totp, 401, stale, 1],
      ],
    );
    assert.equal(String(events()[4]?.userAgent).length, 256);
  });

  test("counts the sign-in budget's 429s apart from Better Auth's", async (t) => {
    const budgetDb = emptyMemoryDb();
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 13, 14, 10) });
    const limited = await startAuthApi(memoryAdapter(budgetDb), authEnv(), { perMinute: 5, perHour: 10 });
    try {
      const answers = [];
      for (let index = 0; index < 6; index += 1) {
        const response = await limited.post("/sign-in/email", { email: OWNER_EMAIL, password: "not it" }, { ip: "198.51.100.94" });
        answers.push([response.status, await response.json()]);
      }
      // Better Auth's per-IP 429 twice, then the budget's: the same answer, but not the same row.
      const [better, , budget] = answers.slice(3);
      assert.deepEqual(answers.map(([status]) => status), [401, 401, 401, 429, 429, 429]);
      assert.deepEqual(budget, better);
      assert.deepEqual(
        events(budgetDb).map((row) => [row.status, row.code ?? null, row.bucket ? "counted" : "own", row.count]),
        [
          [401, "INVALID_EMAIL_OR_PASSWORD", "own", 1],
          [401, "INVALID_EMAIL_OR_PASSWORD", "own", 1],
          [401, "INVALID_EMAIL_OR_PASSWORD", "own", 1],
          [429, null, "counted", 2],
          [429, "SIGN_IN_BUDGET", "counted", 1],
        ],
      );
    } finally {
      await limited.api.close();
    }
  });

  test("past 50 new counted rows in an hour, clients share one row per answer", async (t) => {
    events().length = 0;
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 13, 15, 10) });
    for (let index = 0; index < 52; index += 1) {
      assert.equal((await junk(`2001:db8:4:${index.toString(16)}::1`)).status, 401);
    }
    assert.equal((await junk("2001:db8:4:0::2")).status, 401);
    // Past Better Auth's longest window, so a known client's request runs its clean-up; the hour's cap must outlast it.
    t.mock.timers.tick(2 * 60_000);
    assert.equal((await junk("2001:db8:4:1::1")).status, 401);
    assert.equal((await junk("2001:db8:4:fe::1")).status, 401);
    t.mock.timers.tick(60 * 60_000);
    assert.equal((await junk("2001:db8:4:ff::1")).status, 401);
    assert.deepEqual(
      events().map((row) => [row.ipAddress, row.userAgent, row.count]),
      [
        ["2001:db8:4:0::1", "node", 2],
        ["2001:db8:4:1::1", "node", 2],
        ...Array.from({ length: 48 }, (_, index) => [`2001:db8:4:${(index + 2).toString(16)}::1`, "node", 1]),
        [null, null, 3],
        ["2001:db8:4:ff::1", "node", 1],
      ],
    );
    assert.deepEqual(shape(events().slice(50, 51)), [["/two-factor/verify-totp", 401, "INVALID_TWO_FACTOR_COOKIE"]]);
  });

  test("counts against a row another instance created first", async () => {
    const raceDb = emptyMemoryDb();
    let raced = false;
    const racing = await startAuthApi(
      aroundWrites(raceDb, (method, call, input) => {
        if (method === "create" && input.data?.bucket && !raced) {
          // Another instance creates the row between this one's update and create.
          raced = true;
          events(raceDb).push({ id: "other", ...input.data });
          return Promise.reject(new Error("duplicate key value violates unique constraint"));
        }
        return call();
      }),
    );
    try {
      assert.equal((await junk("198.51.100.7", { api: racing.api })).status, 401);
      assert.deepEqual(
        events(raceDb).map((row) => [row.id, row.count]),
        [["other", 2]],
      );
    } finally {
      await racing.api.close();
    }
  });

  test("holds the answer until its row, own or counted, is written, whether Better Auth or Express answers", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: midHour() });
    const slowDb = emptyMemoryDb();
    const slow = await startAuthApi(
      aroundWrites(slowDb, (method, write) => (method === "create" ? delay(100).then(write) : write())),
      authEnv(),
      { perMinute: 1, perHour: 10 },
    );
    try {
      await slow.post("/sign-in/email", { email: OWNER_EMAIL, password: "not it" });
      assert.equal(slowDb.authEvent.length, 1);
      await junk("198.51.100.7", { api: slow.api });
      assert.equal(slowDb.authEvent.length, 2);
      assert.equal((await slow.post("/sign-in/email", { email: OWNER_EMAIL, password: "not it" })).status, 429);
      assert.equal(slowDb.authEvent.length, 3);
    } finally {
      await slow.api.close();
    }
  });

  test("a client that hangs up before the answer still leaves its row and email", async () => {
    const hangUpDb = emptyMemoryDb();
    const sent: string[] = [];
    let held = () => {};
    let release = () => {};
    const reached = new Promise<void>((resolve) => {
      held = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let mailed = () => {};
    const mail = new Promise<void>((resolve) => {
      mailed = resolve;
    });
    const hangUp = await startAuthApi(
      aroundWrites(
        hangUpDb,
        async (method, call, input) => {
          // Better Auth's limiter reads this client's row first: hold the code check there until the client is gone.
          if (method === "findMany" && String(input.where?.[0]?.value).includes("198.51.100.77")) {
            held();
            await released;
          }
          return call();
        },
        ["rateLimit"],
      ),
      { ...authEnv(), TRUST_PROXY_HOPS: "1" },
      undefined,
      async (subject, text) => {
        sent.push(subject, text);
        mailed();
      },
    );
    try {
      await hangUp.setUpOwner();
      const step = cookieHeader(cookiesOf(await hangUp.post("/sign-in/email", { email: OWNER_EMAIL, password: OWNER_PASSWORD })));
      const body = JSON.stringify({ code: "000000" });
      const { hostname, port } = new URL(hangUp.api.baseUrl);
      const socket = connect(Number(port), hostname);
      socket.write(
        [
          "POST /api/auth/two-factor/verify-totp HTTP/1.1",
          `Host: ${hostname}:${port}`,
          "Content-Type: application/json",
          `Content-Length: ${body.length}`,
          `Origin: ${ORIGIN}`,
          "X-Forwarded-For: 198.51.100.77",
          `Cookie: ${step}`,
          "",
          body,
        ].join("\r\n"),
      );
      await reached;
      await new Promise((resolve) => socket.destroy().once("close", resolve));
      await delay(50);
      release();
      await Promise.race([mail, delay(2_000)]);
      assert.deepEqual(shape(events(hangUpDb)), [
        ["/sign-in/email", 200, null],
        ["/two-factor/verify-totp", 401, "INVALID_CODE"],
      ]);
      assert.equal(sent[0], "Wrong sign-in code");
      assert.match(sent[1] ?? "", /\n\nIP: 198\.51\.100\.77\nUser agent \(sent by the client\): none$/);
    } finally {
      await hangUp.api.close();
    }
  });

  test("keeps at most 64 characters of the client's address", async () => {
    events().length = 0;
    assert.equal((await junk("x".repeat(100))).status, 401);
    assert.equal(String(events()[0]?.ipAddress).length, 64);
  });

  test("holds the answer for a slow mail, but not for one that never finishes", { timeout: 20_000 }, async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    try {
      sendAlert = (subject) => delay(100).then(() => record(subject));
      alerts.length = 0;
      await harness.signIn({ path: "/two-factor/verify-totp", code: totpCode(totpURI) });
      assert.deepEqual(alerts, ["Owner sign-in"]);
      assert.equal(errors.mock.callCount(), 0);
      sendAlert = () => new Promise(() => {});
      const started = performance.now();
      const { second } = await harness.signIn({ path: "/two-factor/verify-totp", code: totpCode(totpURI) });
      const waited = performance.now() - started;
      assert.equal(second.status, 200);
      assert.ok(waited >= 2_900 && waited < 5_000, `answered after ${waited} ms`);
      assert.deepEqual(
        errors.mock.calls.map((call) => call.arguments),
        [["Sign-in alert still sending after 3 s."]],
      );
    } finally {
      sendAlert = record;
    }
  });

  test("a failed write still mails, even when the hour's slot can't be taken, and skips the prune", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const writeDb = emptyMemoryDb();
    const sent: string[] = [];
    let prunes = 0;
    const failing = await startAuthApi(
      aroundWrites(
        writeDb,
        (method, call, input) => {
          if (input.model === "authEvent" && method === "deleteMany") {
            prunes += 1;
          }
          return (input.model === "authEvent" && method === "create") || claim(input)
            ? Promise.reject(new Error("Connection terminated unexpectedly"))
            : call();
        },
        ["authEvent", "rateLimit"],
      ),
      authEnv(),
      undefined,
      async (subject) => {
        sent.push(subject);
      },
    );
    try {
      const { totpURI: uri } = await failing.setUpOwner();
      assert.equal((await failing.signIn({ path: "/two-factor/verify-totp", code: totpCode(uri) })).second.status, 200);
      assert.equal((await failing.signIn({ path: "/two-factor/verify-totp", code: "000000" })).second.status, 401);
      assert.deepEqual(sent, ["Owner sign-in", "Wrong sign-in code"]);
      assert.equal((await junk("198.51.100.7", { api: failing.api })).status, 401);
      // Two password steps, two code checks, the wrong code's slot, and the counted row.
      assert.deepEqual(
        errors.mock.calls.map((call) => call.arguments[0]),
        [
          ...Array.from({ length: 4 }, () => "Sign-in log write failed."),
          "Sign-in alert claim failed.",
          "Sign-in log write failed.",
        ],
      );
      assert.equal(writeDb.authEvent.length, 0);
      assert.equal(prunes, 0);
    } finally {
      await failing.api.close();
    }
  });

  test("a sign-in that failed to start still answers, and logs the lost row", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const broken = await startApiServer(
      createApp({
        env: authEnv(),
        authDatabase: () => {
          throw new Error("Adapter failed to start.");
        },
      }),
    );
    try {
      const answer = await fetch(`${broken.baseUrl}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN },
        body: JSON.stringify({ email: OWNER_EMAIL, password: OWNER_PASSWORD }),
      });
      assert.equal(answer.status, 500);
      assert.deepEqual(
        errors.mock.calls.map((call) => call.arguments[0]),
        ["Sign-in failed to start.", "Unhandled API error.", "Sign-in log write failed."],
      );
    } finally {
      await broken.close();
    }
  });

  test("mails through the contact SMTP settings when no sender is given, to ALERT_TO if set", async (t) => {
    const sent = t.mock.method(SMTPClient.prototype, "sendAsync", async (mail: unknown) => mail);
    for (const [alertTo, to] of [
      [undefined, "contact@gahyki.com"],
      ["private@example.com", "private@example.com"],
    ]) {
      sent.mock.resetCalls();
      const mailing = await startAuthApi(memoryAdapter(emptyMemoryDb()), {
        ...authEnv(),
        SMTP_HOST: "127.0.0.1",
        SMTP_PORT: "587",
        SMTP_USER: "site",
        SMTP_PASSWORD: "not-a-real-password",
        CONTACT_FROM: "site@example.com",
        ALERT_TO: alertTo,
      });
      try {
        const { totpURI: uri } = await mailing.setUpOwner();
        assert.equal((await mailing.signIn({ path: "/two-factor/verify-totp", code: totpCode(uri) })).second.status, 200);
        assert.deepEqual(
          sent.mock.calls.map((call) => {
            const { from, to, subject } = call.arguments[0] as Record<string, unknown>;
            return [from, to, subject];
          }),
          [["site@example.com", to, "Owner sign-in"]],
        );
      } finally {
        await mailing.api.close();
      }
    }
  });

  test("prunes once an hour, and a failed prune still mails and logs as a failed prune", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    t.mock.timers.enable({ apis: ["Date"], now: midHour() });
    const pruneDb = emptyMemoryDb();
    const sent: string[] = [];
    const failing = await startAuthApi(
      aroundWrites(pruneDb, (method, write) => (method === "deleteMany" ? Promise.reject(new Error("Prune failed.")) : write())),
      authEnv(),
      undefined,
      async (subject) => {
        sent.push(subject);
      },
    );
    try {
      const { totpURI: uri } = await failing.setUpOwner();
      assert.equal((await failing.signIn({ path: "/two-factor/verify-totp", code: totpCode(uri) })).second.status, 200);
      assert.deepEqual(sent, ["Owner sign-in"]);
      const pruneErrors = () => errors.mock.calls.map((call) => call.arguments[0]);
      assert.deepEqual(pruneErrors(), ["Sign-in log prune failed."]);
      t.mock.timers.tick(60 * 60_000);
      assert.equal((await failing.post("/sign-in/email", { email: OWNER_EMAIL, password: "not it" })).status, 401);
      assert.deepEqual(pruneErrors(), ["Sign-in log prune failed.", "Sign-in log prune failed."]);
    } finally {
      await failing.api.close();
    }
  });

  test("leaves out early answers, prunes rows after 90 days, and survives a failed mail", async (t) => {
    // An hour no other test here uses, so its first logged answer prunes.
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 13, 18, 30) });
    events().length = 0;
    assert.equal((await harness.post("/two-factor/verify-totp", { code: "123456" })).status, 401);
    // These reach Better Auth with a made-up session cookie, but they aren't logged either.
    const cookie = "better-auth.session_token=x";
    assert.equal((await harness.post("/sign-out", {}, { cookie })).status, 200);
    const session = await fetch(`${harness.api.baseUrl}/api/auth/get-session`, {
      headers: { cookie, "x-forwarded-for": "198.51.100.96" },
    });
    assert.equal(session.status, 200);
    assert.equal(events().length, 0);
    const day = 24 * 60 * 60_000;
    for (const [id, age] of [
      ["old", 91 * day],
      ["recent", 89 * day],
    ] as const) {
      events().push({ id, createdAt: new Date(Date.now() - age), path: "/sign-in/email", status: 401, count: 1 });
    }
    sendAlert = () => Promise.reject(new Error("SMTP is down."));
    try {
      const { second } = await harness.signIn({ path: "/two-factor/verify-totp", code: totpCode(totpURI) });
      assert.equal(second.status, 200);
    } finally {
      sendAlert = record;
    }
    assert.deepEqual(
      events().map((row) => (row.id === "recent" ? "recent" : row.path)),
      ["recent", "/sign-in/email", "/two-factor/verify-totp"],
    );
  });

  test("a failed wrong-code email lets the hour's next wrong code mail", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 13, 17, 10) });
    alerts.length = 0;
    const down = () => Promise.reject(new Error("SMTP is down."));
    try {
      sendAlert = down;
      await wrongCode();
      sendAlert = record;
      await wrongCode();
      // A failed "Owner sign-in" email gives back no slot, so this hour's later wrong codes stay quiet.
      sendAlert = down;
      assert.equal((await harness.signIn({ path: "/two-factor/verify-totp", code: totpCode(totpURI) })).second.status, 200);
      sendAlert = record;
      await wrongCode();
    } finally {
      sendAlert = record;
    }
    assert.deepEqual(alerts, ["Wrong sign-in code"]);
    assert.deepEqual(
      errors.mock.calls.map((call) => call.arguments[0]),
      ["Sign-in alert failed.", "Sign-in alert failed."],
    );
  });

  test("a slot that can't be given back is logged, and the prune still runs", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 13, 20, 58) });
    const keptDb = emptyMemoryDb();
    const failing = await startAuthApi(
      aroundWrites(
        keptDb,
        (method, call, input) => (method === "deleteMany" && claim(input) ? Promise.reject(new Error("Delete failed.")) : call()),
        ["authEvent", "rateLimit"],
      ),
      authEnv(),
      undefined,
      () => Promise.reject(new Error("SMTP is down.")),
    );
    try {
      await failing.setUpOwner();
      const step = await failing.post("/sign-in/email", { email: OWNER_EMAIL, password: OWNER_PASSWORD });
      events(keptDb).push({ id: "old", createdAt: new Date(Date.now() - 91 * 24 * 60 * 60_000), path: "/sign-in/email", status: 401, count: 1 });
      // Into the next hour, so the code check is the hour's first logged answer.
      t.mock.timers.tick(3 * 60_000);
      assert.equal((await failing.post("/two-factor/verify-totp", { code: "000000" }, { cookie: cookieHeader(cookiesOf(step)) })).status, 401);
      assert.deepEqual(
        errors.mock.calls.map((call) => call.arguments[0]),
        ["Sign-in alert failed.", "Sign-in alert claim failed."],
      );
      assert.deepEqual(
        events(keptDb).map((row) => row.path),
        ["/sign-in/email", "/two-factor/verify-totp"],
      );
    } finally {
      await failing.api.close();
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

  test("a session made outside an endpoint is unmarked", async () => {
    const context = await harness.scriptAuth.$context;
    const owner = await context.internalAdapter.findUserByEmail(OWNER_EMAIL);
    assert.ok(owner);
    const session = await context.internalAdapter.createSession(owner.user.id);
    assert.equal((session as { twoFactorVerified?: unknown }).twoFactorVerified, false);
  });
});

describe("the code lockout", () => {
  const db = emptyMemoryDb();
  let harness: Awaited<ReturnType<typeof startAuthApi>>;
  let totpURI: string;
  before(async () => {
    harness = await startAuthApi(memoryAdapter(db));
    ({ totpURI } = await harness.setUpOwner());
  });
  after(() => harness.api.close());

  test("the 10th wrong code locks out even the right one, without X-Retry-After, for the 15 minutes the sign-in form says", async () => {
    let start = 0;
    for (let tries = 1; tries <= 10; tries += 1) {
      start = Date.now();
      const wrong = totpCode(totpURI) === "000000" ? "111111" : "000000";
      const { second } = await harness.signIn({ path: "/two-factor/verify-totp", code: wrong });
      assert.equal(`${second.status} ${(await second.json()).code}`, "401 INVALID_CODE", `try ${tries}`);
    }
    const end = Date.now();
    const lockedUntil = Number((db.twoFactor as { lockedUntil?: Date | null }[])[0]?.lockedUntil);
    assert.ok(lockedUntil >= start + 15 * 60_000 && lockedUntil <= end + 15 * 60_000, "15 minutes from the 10th");
    assert.match(MESSAGES.LOCKED, /\b15 minutes\b/);

    const { second, cookies } = await harness.signIn({ path: "/two-factor/verify-totp", code: totpCode(totpURI) });
    assert.equal(`${second.status} ${(await second.json()).code}`, "429 ACCOUNT_TEMPORARILY_LOCKED");
    assert.equal(second.headers.get("x-retry-after"), null);
    assert.ok(!cookies.has("better-auth.session_token"));
  });
});

describe("a code check whose TOTP secret BETTER_AUTH_SECRET can't read", () => {
  const db = emptyMemoryDb();
  /** Reads of the twoFactor table since the code step was sent. Better Auth reads the row once, so a second is the log line's. */
  let twoFactorReads = 0;
  /** What the database fails at, when a test says so. */
  let failing: "the line's read" | "user look-ups" | "new sessions" | undefined;
  let slowLineReads = false;
  const counted = () => {
    const memory = memoryAdapter(db);
    const adapter: typeof memory = (options) =>
      new Proxy(memory(options), {
        get(inner, key, receiver) {
          const value = Reflect.get(inner, key, receiver);
          if (!["findOne", "findMany", "create"].includes(String(key)) || typeof value !== "function") {
            return value;
          }
          return async (input: { model: string }) => {
            const read = key !== "create" && input.model === "twoFactor";
            twoFactorReads += read ? 1 : 0;
            const lineRead = read && twoFactorReads > 1;
            if (lineRead && slowLineReads) {
              await delay(100);
            }
            if (
              (lineRead && failing === "the line's read") ||
              (key === "findOne" && input.model === "user" && failing === "user look-ups") ||
              (key === "create" && input.model === "session" && failing === "new sessions")
            ) {
              throw new Error("Connection lost.");
            }
            return value.call(inner, input);
          };
        },
      });
    return adapter;
  };
  // Each gets its own random secret; the terminal's encrypts the owner's TOTP secret. Production's AUTH_OWNER_EMAIL is wrong too.
  let terminal: Awaited<ReturnType<typeof startAuthApi>>;
  let production: Awaited<ReturnType<typeof startAuthApi>>;
  let enrollment: Awaited<ReturnType<typeof terminal.setUpOwner>>;
  /** Registered on production, so production reads its TOTP secret; its row comes first. */
  let readable: Awaited<ReturnType<typeof production.registerMember>>;
  /** Registered on the terminal's site, so production can't read its TOTP secret. */
  let unreadable: Awaited<ReturnType<typeof terminal.registerMember>>;
  let unreadablePremium: Awaited<ReturnType<typeof terminal.registerMember>>;
  before(async () => {
    terminal = await startAuthApi(counted());
    production = await startAuthApi(counted(), { ...authEnv(), AUTH_OWNER_EMAIL: "someone-else@example.com" });
    enrollment = await terminal.setUpOwner();
    readable = await production.registerMember("readable@example.com", "a member's long passphrase");
    unreadable = await terminal.registerMember("unreadable@example.com", "another member's passphrase");
    unreadablePremium = await terminal.registerMember("unreadable.premium@example.com", "a premium account's passphrase", "premium");
    // A read of any one row finds this readable one, not the code step's.
    const id = (db.user as unknown as { id: string; email: string }[]).find((user) => user.email === readable.email)?.id;
    const first = db.twoFactor.findIndex((row) => (row as { userId?: unknown }).userId === id);
    assert.ok(first > 0);
    db.twoFactor.unshift(...db.twoFactor.splice(first, 1));
  });
  after(async () => {
    await terminal.api.close();
    await production.api.close();
  });

  const lines = (errors: { mock: { calls: { arguments: unknown[] }[] } }, line = UNREADABLE_TOTP_SECRET) =>
    errors.mock.calls.filter((call) => call.arguments[0] === line).length;
  /** The password step, for a code step to follow. */
  const pending = async (site: typeof terminal, email = OWNER_EMAIL, password = OWNER_PASSWORD) =>
    cookieHeader(cookiesOf(await site.post("/sign-in/email", { email, password })));
  /** A code step with `cookie`, counting only its own reads. */
  const send = (site: typeof terminal, path: string, code: string, cookie: string) => {
    twoFactorReads = 0;
    return site.post(path, { code }, { cookie });
  };
  /** The code step after a password step. */
  const codeStep = async (site: typeof terminal, path: string, code: string) => send(site, path, code, await pending(site));

  test("logs one clear line per code check before the answer, whatever AUTH_OWNER_EMAIL says, and answers as Better Auth does", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    slowLineReads = true;
    t.after(() => {
      slowLineReads = false;
    });
    const checks = [
      ["/two-factor/verify-totp", totpCode(enrollment.totpURI)],
      ["/two-factor/verify-backup-code", enrollment.backupCodes[0] ?? ""],
    ];
    for (const [index, [path, code]] of checks.entries()) {
      const answer = await codeStep(production, path, code);
      assert.equal(answer.status, 500);
      assert.equal(await answer.text(), "");
      assert.equal(lines(errors), index + 1);
    }
    assert.equal(lines(errors, UNREADABLE_MEMBER_TOTP_SECRET), 0);
  });

  test("names the member when it is a member's code step, and reads that account's row, not the first one", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const member = (who: typeof readable) => pending(production, who.email, who.password);
    const unread = await send(production, "/two-factor/verify-totp", totpCode(unreadable.totpURI), await member(unreadable));
    assert.equal(unread.status, 500);
    assert.equal(await unread.text(), "");
    assert.equal(lines(errors, UNREADABLE_MEMBER_TOTP_SECRET), 1);
    assert.equal(lines(errors), 0);
    // Production reads this member's, so it signs in, and the owner's line still comes from the owner's row.
    assert.equal((await send(production, "/two-factor/verify-totp", totpCode(readable.totpURI), await member(readable))).status, 200);
    assert.equal((await codeStep(production, "/two-factor/verify-totp", totpCode(enrollment.totpURI))).status, 500);
    assert.deepEqual([lines(errors), lines(errors, UNREADABLE_MEMBER_TOTP_SECRET)], [1, 1]);
  });

  test("names premium when it is a premium account's code step", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const step = await pending(production, unreadablePremium.email, unreadablePremium.password);
    const unread = await send(production, "/two-factor/verify-totp", totpCode(unreadablePremium.totpURI), step);
    assert.equal(unread.status, 500);
    assert.deepEqual(
      [lines(errors, UNREADABLE_PREMIUM_TOTP_SECRET), lines(errors, UNREADABLE_MEMBER_TOTP_SECRET), lines(errors)],
      [1, 0, 0],
    );
  });

  test("a failed look-up loses only the line, and other 500s add none", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    t.after(() => {
      failing = undefined;
    });
    const code = totpCode(enrollment.totpURI);
    // The sign-in log counts code-step 500s.
    const logged500s = () =>
      (db.authEvent as unknown as { path: string; status: number; count: number }[])
        .filter((row) => row.path === "/two-factor/verify-totp" && row.status === 500)
        .reduce((sum, row) => sum + row.count, 0);
    const before500s = logged500s();
    let cookie = await pending(production);
    failing = "the line's read";
    const answer = await send(production, "/two-factor/verify-totp", code, cookie);
    assert.equal(answer.status, 500);
    assert.equal(await answer.text(), "");
    assert.equal(logged500s(), before500s + 1);
    failing = "new sessions";
    assert.equal((await production.post("/sign-in/email", { email: OWNER_EMAIL, password: OWNER_PASSWORD })).status, 500);
    // The setup secret reads the TOTP secret, so a code step that fails later isn't about it.
    failing = undefined;
    cookie = await pending(terminal);
    failing = "new sessions";
    assert.equal((await send(terminal, "/two-factor/verify-totp", code, cookie)).status, 500);
    // No TOTP row, so nothing to read.
    failing = undefined;
    cookie = await pending(production);
    const rows = db.twoFactor.splice(0);
    t.after(() => void db.twoFactor.push(...rows));
    failing = "user look-ups";
    assert.equal((await send(production, "/two-factor/verify-totp", code, cookie)).status, 500);
    assert.equal(lines(errors), 0);
    assert.equal(lines(errors, UNREADABLE_MEMBER_TOTP_SECRET), 0);
  });

  test("the docs quote each line as the logs show them", async () => {
    const docs = await readFile(new URL("../../docs/owner-sign-in.md", import.meta.url), "utf8");
    for (const line of [UNREADABLE_TOTP_SECRET, UNREADABLE_MEMBER_TOTP_SECRET, UNREADABLE_PREMIUM_TOTP_SECRET]) {
      assert.ok(docs.includes(`"${line.split(";")[0]}"`), line);
    }
  });

  test("a wrong or a right code logs nothing and looks nothing more up", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const wrong = totpCode(enrollment.totpURI) === "000000" ? "111111" : "000000";
    assert.equal((await codeStep(terminal, "/two-factor/verify-totp", wrong)).status, 401);
    assert.equal(twoFactorReads, 1);
    assert.equal((await codeStep(terminal, "/two-factor/verify-totp", totpCode(enrollment.totpURI))).status, 200);
    assert.equal(twoFactorReads, 1);
    assert.equal(lines(errors), 0);
  });
});
