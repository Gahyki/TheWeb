import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { inspect } from "node:util";
import { memoryAdapter } from "better-auth/adapters/memory";
import { parseAuthConfig } from "../../server/authConfig.js";
import { createApp } from "../../server/app.js";
import { createAuth, HTTP_AUTH_ROUTES } from "../../server/betterAuth.js";
import { cancelInvite, createInvite, inviteIdentifier, listInvites, newInviteToken, parseInvite, readInvite } from "../../server/inviteStore.js";
import {
  REGISTER_CHECK_PATH,
  REGISTER_ERRORS,
  REGISTER_FINISH_PATH,
  REGISTER_START_PATH,
  type RegisterErrorCode,
  setupKeyOf,
} from "../../server/registrationContract.js";
import { startApiServer } from "../helpers/apiServer.js";
import { authEnv, emptyMemoryDb, ORIGIN, OWNER_EMAIL, OWNER_PASSWORD, totpCode } from "../helpers/authHarness.js";
import { entryOf } from "../helpers/qrRead.js";
import {
  checkCancelWhileInUse,
  faultyMemory,
  interceptedMemory,
  MEMBER_EMAIL,
  MEMBER_PASSWORD,
  rawPost,
  type RegistrationApi,
  startRegistrationApi,
  wrongCode,
} from "./registrationHarness.js";

type Db = ReturnType<typeof emptyMemoryDb>;
type Row = Record<string, unknown>;
const rows = (db: Db, table: keyof Db) => db[table] as unknown as Row[];
/** Everything a registration could write, apart from rate limits and the sign-in log. */
const stored = (db: Db) => JSON.stringify([db.user, db.account, db.twoFactor, db.session, db.verification]);
const STEPS = [REGISTER_CHECK_PATH, REGISTER_START_PATH, REGISTER_FINISH_PATH];

/** A request for `path` with `token` and, for finish, a password and code that would otherwise pass. */
const stepBody = (path: string, token: unknown) =>
  path === REGISTER_FINISH_PATH ? { token, password: MEMBER_PASSWORD, code: "123456" } : { token };

async function refused(response: Response, code: RegisterErrorCode | string, status?: number) {
  const body = await response.json();
  const expected = code in REGISTER_ERRORS ? REGISTER_ERRORS[code as RegisterErrorCode] : undefined;
  assert.equal(response.status, status ?? expected?.status, `${code}: ${JSON.stringify(body)}`);
  assert.equal(body.code, code);
  if (expected) {
    assert.equal(body.message, expected.message);
  }
}

describe("the registration routes", () => {
  const db = emptyMemoryDb();
  let harness: RegistrationApi;
  let ownerURI: string;
  before(async () => {
    harness = await startRegistrationApi(memoryAdapter(db));
    ({ totpURI: ownerURI } = await harness.setUpOwner());
  });
  after(() => harness.api.close());

  test("the browser may call the five sign-in routes and the three register steps, nothing else", () => {
    assert.deepEqual(
      [...HTTP_AUTH_ROUTES],
      [
        ["/sign-in/email", "POST"],
        ["/sign-out", "POST"],
        ["/get-session", "GET"],
        ["/two-factor/verify-totp", "POST"],
        ["/two-factor/verify-backup-code", "POST"],
        [REGISTER_CHECK_PATH, "POST"],
        [REGISTER_START_PATH, "POST"],
        [REGISTER_FINISH_PATH, "POST"],
      ],
    );
  });

  test("every other path is 404 before Better Auth, signed out, as the owner and as a member", async () => {
    const owner = await harness.signIn(OWNER_EMAIL, OWNER_PASSWORD, { path: "/two-factor/verify-totp", code: totpCode(ownerURI) });
    const member = await harness.register("listed@example.com");
    const memberSession = await harness.signIn(member.email, member.password, {
      path: "/two-factor/verify-totp",
      code: totpCode(member.totpURI),
    });
    for (const cookie of [undefined, owner.cookie, memberSession.cookie]) {
      assert.equal((await harness.me(cookie)).status, cookie ? 200 : 401);
      for (const path of [
        "/two-factor/enable",
        "/two-factor/disable",
        "/two-factor/get-totp-uri",
        "/two-factor/generate-backup-codes",
        "/two-factor/view-backup-codes",
        "/reset-password",
        "/request-password-reset",
        "/sign-up/email",
        "/change-password",
        "/update-user",
        "/list-sessions",
        "/register",
        "/register/",
        "/register/check/",
        "/register/other",
        "/REGISTER/check",
      ]) {
        const rateLimitRows = db.rateLimit.length;
        const response = await harness.post(path, { token: member.token, password: OWNER_PASSWORD, code: "123456" }, { cookie });
        assert.equal(response.status, 404, `${path} ${cookie ? "signed in" : "signed out"}`);
        assert.equal(db.rateLimit.length, rateLimitRows, path);
      }
      for (const path of STEPS) {
        const response = await fetch(`${harness.api.baseUrl}/api/auth${path}`, { headers: cookie ? { cookie, origin: ORIGIN } : {} });
        assert.equal(response.status, 404, `GET ${path}`);
      }
    }
  });

  test("Better Auth's own allowlist also lets only the eight routes through", async () => {
    const settings = parseAuthConfig(authEnv());
    assert.ok("config" in settings);
    const httpAuth = createAuth(settings.config, memoryAdapter(emptyMemoryDb()));
    const send = (path: string, method = "POST") =>
      httpAuth.handler(
        new Request(`${ORIGIN}/api/auth${path}`, {
          method,
          headers: { "content-type": "application/json", origin: ORIGIN, "x-forwarded-for": "192.0.2.10" },
          body: method === "GET" ? undefined : JSON.stringify(stepBody(path, newInviteToken())),
        }),
      );
    for (const path of STEPS) {
      assert.equal((await send(path)).status, 401, path);
    }
    for (const path of ["/two-factor/enable", "/reset-password", "/sign-up/email", "/request-password-reset"]) {
      assert.equal((await send(path)).status, 404, path);
    }
  });

  test("the password is hashed only after a correct code", async (t) => {
    const settings = parseAuthConfig(authEnv());
    assert.ok("config" in settings);
    const httpAuth = createAuth(settings.config, memoryAdapter(emptyMemoryDb()));
    const context = await httpAuth.$context;
    const hash = t.mock.method(context.password, "hash");
    const { token } = await createInvite(context, settings.config.ownerEmail, "hashed@example.com");
    const send = (path: string, body: object) =>
      httpAuth.handler(
        new Request(`${ORIGIN}/api/auth${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: ORIGIN, "x-forwarded-for": "192.0.2.11" },
          body: JSON.stringify({ token, ...body }),
        }),
      );
    const started = await send(REGISTER_START_PATH, {});
    assert.equal(started.status, 200);
    const { totpURI } = await started.json();
    assert.equal((await send(REGISTER_FINISH_PATH, { password: MEMBER_PASSWORD, code: wrongCode(totpURI) })).status, 401);
    assert.equal(hash.mock.callCount(), 0, "a start or a wrong code hashed the password");
    assert.equal((await send(REGISTER_FINISH_PATH, { password: MEMBER_PASSWORD, code: totpCode(totpURI) })).status, 200);
    assert.equal(hash.mock.callCount(), 1);
  });

  test("a missing or malformed token, password or code is 400 on every step, naming the field but not the value", async () => {
    const { token } = await harness.invite("malformed@example.com");
    const before = stored(db);
    for (const path of STEPS) {
      for (const bad of [undefined, "", token.slice(1), `${token}x`, `${token.slice(2)}-_`, 12345, [token]]) {
        const response = await harness.post(path, { ...stepBody(path, token), token: bad });
        const body = await response.json();
        assert.equal(response.status, 400, `${path} ${bad}`);
        assert.equal(body.code, "VALIDATION_ERROR");
        assert.match(body.message, /token/);
        assert.ok(!body.message.includes(token.slice(2)), body.message);
      }
    }
    for (const [password, code] of [
      [undefined, "123456"],
      [12345678901234, "123456"],
      [MEMBER_PASSWORD, "12345"],
      [MEMBER_PASSWORD, "1234567"],
      [MEMBER_PASSWORD, "12345a"],
      [MEMBER_PASSWORD, 123456],
      [MEMBER_PASSWORD, undefined],
    ]) {
      const response = await harness.finish(token, password, code);
      assert.equal(response.status, 400, `${password} ${code}`);
      assert.equal((await response.json()).code, "VALIDATION_ERROR");
    }
    assert.equal(stored(db), before);
  });

  test("an unknown, expired, cancelled, replaced, used or owner's invite is 401 on every step, and changes nothing", async () => {
    const cancelled = await harness.invite("cancelled@example.com");
    await cancelInvite(harness.context, "cancelled@example.com");
    const replaced = await harness.invite("replaced@example.com");
    await harness.invite("replaced@example.com");
    const used = await harness.register("used@example.com");
    // createInvite refuses the owner's email, so these rows are written by hand.
    const owner = await harness.plantInvite(OWNER_EMAIL);
    const ownerUpperCase = await harness.plantInvite(OWNER_EMAIL.toUpperCase());
    // One expired invite per step, each started and then past its end, so each step is the first to read it.
    const expired: Record<string, { token: string; totpURI: string }> = {};
    for (const path of STEPS) {
      const { token } = await harness.invite(`expired${STEPS.indexOf(path)}@example.com`);
      expired[path] = { token, totpURI: await harness.startSetup(token) };
    }
    for (const row of rows(db, "verification")) {
      if (parseInvite(String(row.value))?.email.startsWith("expired")) {
        row.expiresAt = new Date(Date.now() - 1);
      }
    }
    // Reading an expired row deletes it, as Better Auth's clean-up would; the rest stays as it was.
    const live = () =>
      JSON.stringify([db.user, db.account, db.twoFactor, db.session, rows(db, "verification").filter((row) => new Date(String(row.expiresAt)).getTime() > Date.now())]);
    const before = live();
    for (const path of STEPS) {
      const tokens = {
        unknown: newInviteToken(),
        expired: expired[path].token,
        cancelled: cancelled.token,
        replaced: replaced.token,
        used: used.token,
        owner,
        ownerUpperCase,
      };
      for (const [label, token] of Object.entries(tokens)) {
        const code = totpCode(label === "expired" ? expired[path].totpURI : used.totpURI);
        const response = await harness.post(path, { ...stepBody(path, token), code });
        await refused(response, "INVALID_INVITE").catch((error) => assert.fail(`${path} ${label}: ${error.message}`));
      }
    }
    assert.equal(live(), before);
    assert.equal(rows(db, "user").filter((user) => String(user.email).startsWith("expired")).length, 0);
  });

  test("an invite whose email already has an account is 409 on every step, and changes nothing", async () => {
    const { token } = await harness.invite("taken@example.com");
    const totpURI = await harness.startSetup(token);
    await harness.context.internalAdapter.createUser(
      { email: "taken@example.com", name: "Member", emailVerified: false, role: "member" },
      { method: "email-password" },
    );
    const before = stored(db);
    for (const path of STEPS) {
      const response = await harness.post(path, { ...stepBody(path, token), code: totpCode(totpURI) });
      await refused(response, "ALREADY_REGISTERED");
    }
    assert.equal(stored(db), before);
  });

  test("a member registers with no session or cookie, then signs in with TOTP or a backup code, once each", async () => {
    const { token } = await harness.invite(" Member@Example.com ");
    const checked = await harness.check(token);
    assert.equal(checked.status, 200);
    assert.deepEqual(await checked.json(), { email: MEMBER_EMAIL });

    const started = await harness.start(token);
    assert.equal(started.status, 200);
    const { totpURI } = await started.json();
    assert.ok(totpURI.startsWith("otpauth://totp/Gahyki:member%40example.com?"), totpURI);
    assert.deepEqual(entryOf(totpURI), { label: `Gahyki:${MEMBER_EMAIL}`, issuer: "Gahyki" });
    const key = setupKeyOf(totpURI) ?? "";
    assert.match(key, /^[A-Z2-7]{52}$/);
    // Nothing that signs in exists yet, and the key is stored only encrypted.
    assert.equal(rows(db, "user").filter((user) => user.email === MEMBER_EMAIL).length, 0);
    assert.ok(!JSON.stringify(db.verification).includes(key));
    assert.equal((await harness.post("/sign-in/email", { email: MEMBER_EMAIL, password: MEMBER_PASSWORD })).status, 401);

    const finished = await harness.finish(token, MEMBER_PASSWORD, totpCode(totpURI));
    assert.equal(finished.status, 200);
    const { email, backupCodes } = await finished.json();
    assert.equal(email, MEMBER_EMAIL);
    assert.equal(backupCodes.length, 10);
    for (const code of backupCodes) {
      assert.match(code, /^[a-zA-Z0-9]{5}-[a-zA-Z0-9]{5}$/);
    }
    for (const response of [checked, started, finished]) {
      assert.deepEqual(response.headers.getSetCookie(), []);
      assert.equal(response.headers.get("cache-control"), "no-store");
    }

    const user = rows(db, "user").find((row) => row.email === MEMBER_EMAIL) ?? {};
    assert.deepEqual(
      [user.name, user.role, user.emailVerified, user.twoFactorEnabled],
      ["Member", "member", false, true],
    );
    const [account] = rows(db, "account").filter((row) => row.userId === user.id);
    assert.equal(account?.providerId, "credential");
    assert.notEqual(account?.password, MEMBER_PASSWORD);
    const [twoFactor] = rows(db, "twoFactor").filter((row) => row.userId === user.id);
    assert.deepEqual([twoFactor?.verified, twoFactor?.failedVerificationCount], [true, 0]);
    assert.ok(!JSON.stringify(twoFactor).includes(key));
    assert.ok(!backupCodes.some((code: string) => JSON.stringify(db).includes(code)));
    assert.equal(rows(db, "session").filter((row) => row.userId === user.id).length, 0);
    // The invite is used up.
    await refused(await harness.check(token), "INVALID_INVITE");

    const totp = await harness.signIn(MEMBER_EMAIL, MEMBER_PASSWORD, { path: "/two-factor/verify-totp", code: totpCode(totpURI) });
    assert.equal(totp.second.status, 200);
    const me = await harness.me(totp.cookie);
    assert.equal(me.status, 200);
    assert.deepEqual(await me.json(), { email: MEMBER_EMAIL, role: "member", menu: [{ path: "/sandbox", label: "Sandbox" }] });
    const session = await fetch(`${harness.api.baseUrl}/api/auth/get-session`, { headers: { cookie: totp.cookie } });
    assert.equal((await session.json())?.user?.role, "member");

    const backup = await harness.signIn(MEMBER_EMAIL, MEMBER_PASSWORD, { path: "/two-factor/verify-backup-code", code: backupCodes[0] });
    assert.equal(backup.second.status, 200);
    assert.equal((await harness.me(backup.cookie)).status, 200);
    const reused = await harness.signIn(MEMBER_EMAIL, MEMBER_PASSWORD, { path: "/two-factor/verify-backup-code", code: backupCodes[0] });
    assert.notEqual(reused.second.status, 200);
    const passwordOnly = await harness.post("/sign-in/email", { email: MEMBER_EMAIL, password: MEMBER_PASSWORD });
    assert.equal((await passwordOnly.json()).twoFactorRedirect, true);
  });

  test("a premium invite registers a premium account, which signs in and opens what members open", async () => {
    const email = "premium@example.com";
    const { token, role } = await harness.invite(email, "premium");
    assert.equal(role, "premium");
    assert.deepEqual(await (await harness.check(token)).json(), { email });
    const totpURI = await harness.startSetup(token);
    const finished = await harness.finish(token, MEMBER_PASSWORD, totpCode(totpURI));
    assert.equal(finished.status, 200);
    const { backupCodes, ...rest } = await finished.json();
    assert.deepEqual(rest, { email, role: "premium" });
    const user = rows(db, "user").find((row) => row.email === email) ?? {};
    assert.deepEqual([user.name, user.role, user.emailVerified, user.twoFactorEnabled], ["Premium", "premium", false, true]);

    for (const secondFactor of [
      { path: "/two-factor/verify-totp", code: totpCode(totpURI) },
      { path: "/two-factor/verify-backup-code", code: backupCodes[0] },
    ]) {
      const signedIn = await harness.signIn(email, MEMBER_PASSWORD, secondFactor);
      assert.equal(signedIn.second.status, 200, secondFactor.path);
      assert.deepEqual(await (await harness.me(signedIn.cookie)).json(), {
        email,
        role: "premium",
        menu: [{ path: "/sandbox", label: "Sandbox" }],
      });
    }
  });

  test("an invite that says it is the owner's, or has an unknown role, is no invite; one with no role is a member's", async () => {
    const { internalAdapter } = harness.context;
    const plant = async (email: string, role?: string) => {
      const token = newInviteToken();
      const value = JSON.stringify({ kind: "invite", email, ...(role === undefined ? {} : { role }), createdAt: Date.now(), wrongCodes: 0 });
      await internalAdapter.createVerificationValue({ identifier: inviteIdentifier(token), value, expiresAt: new Date(Date.now() + 60_000) });
      return token;
    };
    for (const role of ["owner", "admin"]) {
      const token = await plant(`as-${role}@example.com`, role);
      for (const path of STEPS) {
        await refused(await harness.post(path, stepBody(path, token)), "INVALID_INVITE");
      }
    }
    const older = await plant("older@example.com");
    const totpURI = await harness.startSetup(older);
    const finished = await harness.finish(older, MEMBER_PASSWORD, totpCode(totpURI));
    assert.equal((await finished.json()).role, "member");
    assert.equal(rows(db, "user").find((row) => row.email === "older@example.com")?.role, "member");
    assert.equal(rows(db, "user").filter((row) => String(row.email).startsWith("as-")).length, 0);
  });

  test("extra body fields set nothing: the account is the invited email, a member, with two-factor on", async () => {
    const email = "extra-fields@example.com";
    const { token } = await harness.invite(email);
    const extra = { role: "owner", email: "other@example.com", twoFactorEnabled: false, emailVerified: true, name: "x", id: "fixed-id" };
    const started = await harness.post(REGISTER_START_PATH, { ...extra, token });
    assert.equal(started.status, 200);
    const { totpURI } = await started.json();
    const finished = await harness.post(REGISTER_FINISH_PATH, { ...extra, token, password: MEMBER_PASSWORD, code: totpCode(totpURI) });
    assert.equal(finished.status, 200);
    assert.equal((await finished.json()).email, email);
    const users = rows(db, "user").filter((user) => user.email === email);
    assert.deepEqual(
      users.map((user) => [user.name, user.role, user.emailVerified, user.twoFactorEnabled, user.id === "fixed-id"]),
      [["Member", "member", false, true, false]],
    );
    const [twoFactor] = rows(db, "twoFactor").filter((row) => row.userId === users[0]?.id);
    assert.equal(twoFactor?.verified, true);
    assert.deepEqual(
      rows(db, "user").filter((user) => user.email === "other@example.com" || user.id === "fixed-id"),
      [],
    );
    assert.equal(rows(db, "user").filter((user) => user.role === "owner").length, 1);
  });

  test("cancel and replace end a link that is in use, and say so only when they did", () => checkCancelWhileInUse(harness));

  test("an abandoned setup leaves nothing that signs in; the link still works, and a new start makes the old key's codes wrong", async () => {
    const email = "abandoned@example.com";
    const { token } = await harness.invite(email);
    let oldURI = await harness.startSetup(token);
    assert.equal(rows(db, "user").filter((user) => user.email === email).length, 0);
    assert.equal((await harness.post("/sign-in/email", { email, password: MEMBER_PASSWORD })).status, 401);
    assert.equal((await harness.check(token)).status, 200);

    let newURI = await harness.startSetup(token);
    // Two keys share a current code about once in a million setups; start again if they do.
    while ([-1, 0, 1].some((step) => totpCode(newURI, Date.now() + step * 30_000) === totpCode(oldURI))) {
      oldURI = newURI;
      newURI = await harness.startSetup(token);
    }
    assert.notEqual(setupKeyOf(newURI), setupKeyOf(oldURI));
    await refused(await harness.finish(token, MEMBER_PASSWORD, totpCode(oldURI)), "INVALID_SETUP_CODE");
    assert.equal(rows(db, "user").filter((user) => user.email === email).length, 0);
    assert.equal((await harness.finish(token, MEMBER_PASSWORD, totpCode(newURI))).status, 200);
  });

  test("an invite allows 4 wrong codes, keeps the count across a restart, and the 5th ends it", async () => {
    const email = "wrong@example.com";
    const { token, expiresAt } = await harness.invite(email);
    const wrongCodes = async () => (await listInvites(harness.context)).find((invite) => invite.email === email)?.wrongCodes;
    let totpURI = await harness.startSetup(token);
    for (let tries = 1; tries <= 4; tries += 1) {
      await refused(await harness.finish(token, MEMBER_PASSWORD, wrongCode(totpURI)), "INVALID_SETUP_CODE");
      assert.equal(await wrongCodes(), tries);
    }
    totpURI = await harness.startSetup(token);
    assert.equal(await wrongCodes(), 4);
    // Neither the wrong codes nor the restart move the invite's end.
    assert.deepEqual((await readInvite(harness.context, token))?.expiresAt, expiresAt);
    await refused(await harness.finish(token, MEMBER_PASSWORD, wrongCode(totpURI)), "TOO_MANY_SETUP_CODES");
    assert.equal(await wrongCodes(), undefined);
    await refused(await harness.check(token), "INVALID_INVITE");
    await refused(await harness.finish(token, MEMBER_PASSWORD, totpCode(totpURI)), "INVALID_INVITE");
    assert.equal(rows(db, "user").filter((user) => user.email === email).length, 0);
  });

  test("a code from the step before still works, as at sign-in, and one three steps away is wrong", async (t) => {
    const { token } = await harness.invite("stale@example.com");
    const totpURI = await harness.startSetup(token);
    // The middle of a step, so the request can't cross into the next.
    t.mock.timers.enable({ apis: ["Date"], now: (Math.floor(Date.now() / 30_000) + 0.5) * 30_000 });
    for (const offset of [-90_000, 90_000]) {
      await refused(await harness.finish(token, MEMBER_PASSWORD, totpCode(totpURI, Date.now() + offset)), "INVALID_SETUP_CODE");
    }
    assert.equal((await harness.finish(token, MEMBER_PASSWORD, totpCode(totpURI, Date.now() - 30_000))).status, 200);
  });

  test("finish before start, or with a password under 12 or over 128 characters, is 400 and counts no code", async () => {
    const email = "lengths@example.com";
    const { token } = await harness.invite(email);
    const before = stored(db);
    await refused(await harness.finish(token, MEMBER_PASSWORD, "123456"), "SETUP_NOT_STARTED");
    // The setup is checked first, so a short password changes nothing about what to do next.
    await refused(await harness.finish(token, "short", "123456"), "SETUP_NOT_STARTED");
    assert.equal(stored(db), before);
    const totpURI = await harness.startSetup(token);
    const afterStart = stored(db);
    for (const [password, code] of [
      ["x".repeat(11), "PASSWORD_TOO_SHORT"],
      ["x".repeat(129), "PASSWORD_TOO_LONG"],
    ]) {
      await refused(await harness.finish(token, password, wrongCode(totpURI)), code, 400);
      await refused(await harness.finish(token, password, totpCode(totpURI)), code, 400);
    }
    assert.equal(stored(db), afterStart);
    assert.equal((await harness.finish(token, "x".repeat(12), totpCode(totpURI))).status, 200);

    const longest = await harness.register("longest@example.com", "y".repeat(128));
    const signedIn = await harness.signIn(longest.email, longest.password, {
      path: "/two-factor/verify-totp",
      code: totpCode(longest.totpURI),
    });
    assert.equal((await harness.me(signedIn.cookie)).status, 200);
  });

  test("the owner's session cookie on any step changes nothing for the owner", async () => {
    const owner = await harness.signIn(OWNER_EMAIL, OWNER_PASSWORD, { path: "/two-factor/verify-totp", code: totpCode(ownerURI) });
    const ownerRows = () => {
      const user = rows(db, "user").find((row) => row.email === OWNER_EMAIL);
      return JSON.stringify([
        user,
        rows(db, "account").filter((row) => row.userId === user?.id),
        rows(db, "twoFactor").filter((row) => row.userId === user?.id),
        rows(db, "session").filter((row) => row.userId === user?.id),
      ]);
    };
    const before = ownerRows();
    const email = "with-owner-cookie@example.com";
    const { token } = await harness.invite(email);
    const init = { cookie: owner.cookie };
    assert.equal((await harness.check(token, init)).status, 200);
    const started = await harness.start(token, init);
    const { totpURI } = await started.json();
    const finished = await harness.finish(token, MEMBER_PASSWORD, totpCode(totpURI), init);
    assert.equal(finished.status, 200);
    assert.equal((await finished.json()).email, email);
    for (const response of [started, finished]) {
      assert.deepEqual(response.headers.getSetCookie(), []);
    }
    assert.equal(ownerRows(), before);
    const me = await harness.me(owner.cookie);
    assert.deepEqual(await me.json(), { email: OWNER_EMAIL, role: "owner", menu: [{ path: "/sandbox", label: "Sandbox" }] });
    // The owner's key still signs in; the member's is the member's own.
    assert.equal(
      (await harness.signIn(OWNER_EMAIL, OWNER_PASSWORD, { path: "/two-factor/verify-totp", code: totpCode(ownerURI) })).second.status,
      200,
    );
    const member = await harness.signIn(email, MEMBER_PASSWORD, { path: "/two-factor/verify-totp", code: totpCode(totpURI) });
    assert.deepEqual(await (await harness.me(member.cookie)).json(), { email, role: "member", menu: [{ path: "/sandbox", label: "Sandbox" }] });
  });

  test("a cross-site, origin-less or navigating request is 403 before the invite is read", async () => {
    const { token } = await harness.invite("origin@example.com");
    const totpURI = await harness.startSetup(token);
    const owner = await harness.signIn(OWNER_EMAIL, OWNER_PASSWORD, { path: "/two-factor/verify-totp", code: totpCode(ownerURI) });
    const before = stored(db);
    for (const path of STEPS) {
      const body = { ...stepBody(path, token), code: totpCode(totpURI) };
      for (const [init, code] of [
        [{ origin: "https://evil.example" }, "INVALID_ORIGIN"],
        [{ origin: "http://localhost:5174" }, "INVALID_ORIGIN"],
        [{ origin: null }, "MISSING_OR_NULL_ORIGIN"],
        [{ origin: "null" }, "MISSING_OR_NULL_ORIGIN"],
        [{ origin: "https://evil.example", cookie: owner.cookie }, "INVALID_ORIGIN"],
      ] as const) {
        await refused(await harness.post(path, body, init), code, 403);
      }
      const navigation = await rawPost(
        harness.api.baseUrl,
        `/api/auth${path}`,
        { "content-type": "application/json", "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "x-forwarded-for": "192.0.2.77" },
        JSON.stringify(body),
      );
      assert.equal(navigation.status, 403, path);
      assert.equal(JSON.parse(navigation.body).code, "CROSS_SITE_NAVIGATION_LOGIN_BLOCKED");
    }
    assert.equal(stored(db), before);
  });

  test("bodies are JSON only, readable and capped at 10 kB", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const { token } = await harness.invite("body@example.com");
    for (const path of STEPS) {
      const text = await harness.post(path, JSON.stringify(stepBody(path, token)), { contentType: "text/plain" });
      assert.equal(text.status, 415, path);
      const form = await harness.post(path, `token=${token}`, { contentType: "application/x-www-form-urlencoded" });
      assert.equal(form.status, 415, path);
      const big = await harness.post(path, { ...stepBody(path, token), password: "x".repeat(11_000) });
      assert.equal(big.status, 413, path);
      const broken = await harness.post(path, '{"token":', {});
      assert.equal(broken.status, 400, path);
    }
    // A charset or Content-Encoding the body parser can't read is the client's error, not an unhandled one.
    for (const [headers, status] of [
      [{ "content-type": "application/json; charset=latin1" }, 415],
      [{ "content-type": "application/json", "content-encoding": "bogus" }, 415],
      [{ "content-type": "application/json", "content-encoding": "gzip" }, 400],
    ] as const) {
      const unread = await rawPost(
        harness.api.baseUrl,
        `/api/auth${REGISTER_CHECK_PATH}`,
        { ...headers, origin: ORIGIN, "x-forwarded-for": "192.0.2.88" },
        JSON.stringify({ token }),
      );
      assert.deepEqual([unread.status, JSON.parse(unread.body)], [status, { error: "The request could not be read." }], JSON.stringify(headers));
    }
    assert.deepEqual(errors.mock.calls, []);
    assert.equal((await harness.check(token)).status, 200);
  });

  test("each step takes 5 requests a minute from one client, an IPv6 client by its /64", async () => {
    for (const path of STEPS) {
      for (const [label, ip] of [
        ["IPv4", (_index: number) => `203.0.113.${STEPS.indexOf(path) + 1}`],
        ["IPv6", (index: number) => `2001:db8:${STEPS.indexOf(path) + 1}::${index + 1}`],
      ] as const) {
        const statuses = [];
        for (let index = 0; index < 6; index += 1) {
          const response = await harness.post(path, stepBody(path, newInviteToken()), { ip: ip(index) });
          statuses.push(response.status);
          if (response.status === 429) {
            assert.ok(Number(response.headers.get("x-retry-after")) > 0);
          }
        }
        assert.deepEqual(statuses, [401, 401, 401, 401, 401, 429], `${path} ${label}`);
      }
    }
    // Counted per step: the first step's limit doesn't refuse the next one.
    assert.equal((await harness.check(newInviteToken(), { ip: "203.0.113.9" })).status, 401);
    assert.equal((await harness.start(newInviteToken(), { ip: "203.0.113.1" })).status, 401);
  });
});

describe("a registration that fails part way", () => {
  test("a failed write rolls back: 500, no account, the invite as it was, and a retry works", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const db = emptyMemoryDb();
    let failures = 1;
    const harness = await startRegistrationApi(faultyMemory(db, { failWrite: () => failures-- > 0 }));
    try {
      await harness.setUpOwner();
      const { token } = await harness.invite();
      const totpURI = await harness.startSetup(token);
      await refused(await harness.finish(token, MEMBER_PASSWORD, wrongCode(totpURI)), "INVALID_SETUP_CODE");
      const before = stored(db);
      const failed = await harness.finish(token, MEMBER_PASSWORD, totpCode(totpURI));
      assert.equal(failed.status, 500);
      assert.deepEqual(await failed.json(), { code: "REGISTRATION_FAILED", message: "Registration failed. Try again." });
      assert.equal(stored(db), before);
      assert.equal(rows(db, "user").length, 1);
      assert.equal((await readInvite(harness.context, token))?.record.wrongCodes, 1);
      assert.ok(errors.mock.calls.some((call) => call.arguments.join(" ") === "Registration failed. Connection terminated unexpectedly"));
      const retried = await harness.finish(token, MEMBER_PASSWORD, totpCode(totpURI));
      assert.equal(retried.status, 200);
      assert.equal(rows(db, "twoFactor").length, 2);
    } finally {
      await harness.api.close();
    }
  });

  test("a failed start write keeps the invite as it was, with its key and count, and a retry works", async (t) => {
    t.mock.method(console, "error", () => {});
    const db = emptyMemoryDb();
    let failures = 0;
    const harness = await startRegistrationApi(
      interceptedMemory(db, (method, input, call) => {
        // A start stores the invite again with its new setup.
        if (method === "create" && input.model === "verification" && String(input.data?.value).includes('"setup"') && failures > 0) {
          failures -= 1;
          return Promise.reject(new Error("Connection terminated unexpectedly"));
        }
        return call();
      }),
    );
    try {
      await harness.setUpOwner();
      const { token } = await harness.invite();
      const totpURI = await harness.startSetup(token);
      await refused(await harness.finish(token, MEMBER_PASSWORD, wrongCode(totpURI)), "INVALID_SETUP_CODE");
      const before = await readInvite(harness.context, token);
      failures = 1;
      assert.equal((await harness.start(token)).status, 500);
      assert.deepEqual(await readInvite(harness.context, token), before);
      const retried = await harness.startSetup(token);
      assert.equal((await harness.finish(token, MEMBER_PASSWORD, totpCode(retried))).status, 200);
    } finally {
      await harness.api.close();
    }
  });

  test("an account another request made for the email first is 409, with nothing of this one kept", async (t) => {
    t.mock.method(console, "error", () => {});
    const db = emptyMemoryDb();
    let raced = false;
    const harness = await startRegistrationApi(
      interceptedMemory(db, (method, input, call, inTransaction) => {
        if (method === "create" && input.model === "user" && inTransaction && !raced) {
          // Another instance commits the same email between this one's checks and its write.
          raced = true;
          db.user.push({ ...input.data, id: "other-instance" } as never);
          return Promise.reject(new Error('duplicate key value violates unique constraint "user_email_key"'));
        }
        return call();
      }),
    );
    try {
      await harness.setUpOwner();
      const { token } = await harness.invite();
      const totpURI = await harness.startSetup(token);
      await refused(await harness.finish(token, MEMBER_PASSWORD, totpCode(totpURI)), "ALREADY_REGISTERED");
      assert.deepEqual(
        rows(db, "user").map((user) => user.id === "other-instance"),
        [false, true],
      );
      assert.equal(db.account.length, 1);
      assert.equal(db.twoFactor.length, 1);
    } finally {
      await harness.api.close();
    }
  });

  test("an invite another request used first is 409 INVITE_BUSY on start and finish, and nothing changes", async () => {
    const db = emptyMemoryDb();
    let busy = false;
    const harness = await startRegistrationApi(faultyMemory(db, { busy: () => busy }));
    try {
      await harness.setUpOwner();
      const { token } = await harness.invite();
      const totpURI = await harness.startSetup(token);
      const before = stored(db);
      busy = true;
      await refused(await harness.start(token), "INVITE_BUSY");
      await refused(await harness.finish(token, MEMBER_PASSWORD, totpCode(totpURI)), "INVITE_BUSY");
      await refused(await harness.finish(token, MEMBER_PASSWORD, wrongCode(totpURI)), "INVITE_BUSY");
      assert.equal(stored(db), before);
      busy = false;
      assert.equal((await harness.finish(token, MEMBER_PASSWORD, totpCode(totpURI))).status, 200);
    } finally {
      await harness.api.close();
    }
  });
});

describe("a request that lands between a step's first read and its transaction", () => {
  /** A harness where the request given to `between` runs right after the next invite read outside a transaction. */
  async function racingHarness() {
    let pending: (() => Promise<unknown>) | undefined;
    const harness = await startRegistrationApi(
      interceptedMemory(emptyMemoryDb(), async (method, input, call, inTransaction) => {
        const result = await call();
        const request = pending;
        if (request && method === "findMany" && input.model === "verification" && !inTransaction) {
          pending = undefined;
          await request();
        }
        return result;
      }),
    );
    const between = (request: () => Promise<unknown>) => {
      pending = request;
    };
    return { harness, between };
  }

  test("a start makes the finish check the key it stored, which the account keeps", async (t) => {
    const { harness, between } = await racingHarness();
    try {
      const { token } = await harness.invite();
      const oldURI = await harness.startSetup(token);
      const code = totpCode(oldURI);
      let newURI = "";
      between(async () => {
        newURI = await harness.startSetup(token);
      });
      const raced = await harness.finish(token, MEMBER_PASSWORD, code);
      if ([-1, 0, 1].some((step) => totpCode(newURI, Date.now() + step * 30_000) === code)) {
        // Two keys share a current code about once in a million setups.
        t.skip("the two keys shared a code");
        return;
      }
      await refused(raced, "INVALID_SETUP_CODE");
      const totp = { path: "/two-factor/verify-totp", code: totpCode(newURI) };
      assert.equal((await harness.finish(token, MEMBER_PASSWORD, totp.code)).status, 200);
      assert.equal((await harness.signIn(MEMBER_EMAIL, MEMBER_PASSWORD, totp)).second.status, 200);
    } finally {
      await harness.api.close();
    }
  });

  test("a wrong code keeps its count through the start", async () => {
    const { harness, between } = await racingHarness();
    try {
      const { token } = await harness.invite();
      const totpURI = await harness.startSetup(token);
      between(async () => refused(await harness.finish(token, MEMBER_PASSWORD, wrongCode(totpURI)), "INVALID_SETUP_CODE"));
      await harness.startSetup(token);
      assert.equal((await readInvite(harness.context, token))?.record.wrongCodes, 1);
    } finally {
      await harness.api.close();
    }
  });
});

describe("the registration budget", () => {
  test("caps the three steps together per minute, then per hour, apart from sign-in's", async (t) => {
    const db = emptyMemoryDb();
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 15, 9) + 30_700 });
    const harness = await startRegistrationApi(memoryAdapter(db), {
      registerBudget: { perMinute: 3, perHour: 4 },
      signInBudget: { perMinute: 2, perHour: 100 },
    });
    const signIn = () => harness.post("/sign-in/email", { email: OWNER_EMAIL, password: "not the password" });
    const budgetRows = () =>
      Object.fromEntries(
        rows(db, "rateLimit")
          .filter((row) => String(row.key).startsWith("global|"))
          .map((row) => [String(row.key).split("|").slice(1, 3).join(" "), row.count]),
      );
    try {
      for (let index = 0; index < 2; index += 1) {
        assert.equal((await signIn()).status, 401);
      }
      assert.equal((await harness.check(newInviteToken())).status, 401);
      assert.equal((await harness.start(newInviteToken())).status, 401);
      assert.equal((await harness.finish(newInviteToken(), MEMBER_PASSWORD, "123456")).status, 401);
      const minute = await harness.check(newInviteToken());
      assert.equal(minute.status, 429);
      assert.equal(minute.headers.get("x-retry-after"), "30");
      assert.deepEqual(await minute.json(), { message: "Too many requests. Please try again later." });
      assert.equal((await signIn()).status, 429);
      assert.deepEqual(budgetRows(), { "/sign-in/email minute": 2, "/sign-in/email hour": 2, "/register minute": 3, "/register hour": 3 });

      t.mock.timers.tick(60_000);
      assert.equal((await harness.finish(newInviteToken(), MEMBER_PASSWORD, "123456")).status, 401);
      const hour = await harness.start(newInviteToken());
      assert.equal(hour.status, 429);
      assert.equal(hour.headers.get("x-retry-after"), String(60 * 60 - 90));
      assert.equal((await signIn()).status, 401);
    } finally {
      await harness.api.close();
    }
  });

  test("the app's own budget is 10 a minute and 30 an hour, in the rows the docs' clean-up matches", async (t) => {
    const minuteEnd = Date.UTC(2026, 11, 15, 0, 1);
    const hourEnd = Date.UTC(2026, 11, 15, 1);
    const db = emptyMemoryDb();
    (db.rateLimit as unknown[]).push(
      { id: "minute", key: `global|/register|minute|${minuteEnd}`, count: 9, lastRequest: minuteEnd },
      { id: "hour", key: `global|/register|hour|${hourEnd}`, count: 29, lastRequest: hourEnd },
    );
    t.mock.timers.enable({ apis: ["Date"], now: minuteEnd - 30_000 });
    const api = await startApiServer(createApp({ env: authEnv(), authDatabase: memoryAdapter(db) }));
    let ip = 0;
    const attempt = () => {
      ip += 1;
      return fetch(`${api.baseUrl}/api/auth${REGISTER_CHECK_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN, "x-forwarded-for": `198.51.100.${ip}` },
        body: JSON.stringify({ token: newInviteToken() }),
      });
    };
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

describe("what registration prints and stores", () => {
  test("no token, password, setup key, code or backup code reaches the console, the sign-in log or a stored row", async (t) => {
    const printed: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug", "trace"] as const) {
      t.mock.method(console, method, (...args: unknown[]) => {
        printed.push(args.map((arg) => (typeof arg === "string" ? arg : inspect(arg, { depth: 6 }))).join(" "));
      });
    }
    const db = emptyMemoryDb();
    let failures = 1;
    const harness = await startRegistrationApi(faultyMemory(db, { failWrite: () => failures-- > 0 }), {
      env: { ...authEnv(), TRUST_PROXY_HOPS: "1" },
      sendAlert: async () => {},
    });
    const secrets: string[] = [];
    try {
      await harness.setUpOwner();
      const { token } = await harness.invite();
      const password = "a password no log should hold";
      secrets.push(token, password);
      const totpURI = await harness.startSetup(token);
      secrets.push(setupKeyOf(totpURI) ?? "missing key");
      const wrong = wrongCode(totpURI);
      await harness.finish(token, password, wrong);
      await harness.finish(`${token}x`, password, wrong);
      await harness.finish(token, password, "12345x");
      await harness.finish(token, password, totpCode(totpURI), { origin: "https://evil.example" });
      await harness.finish(token, "short", totpCode(totpURI));
      const code = totpCode(totpURI);
      assert.equal((await harness.finish(token, password, code)).status, 500);
      const finished = await harness.finish(token, password, totpCode(totpURI));
      const { backupCodes } = await finished.json();
      secrets.push(...backupCodes);
      await harness.check(token);
      await harness.signIn(MEMBER_EMAIL, password, { path: "/two-factor/verify-backup-code", code: backupCodes[0] });
      await harness.signIn(MEMBER_EMAIL, "not the password at all", { path: "/two-factor/verify-totp", code: wrong });
      const codes = [wrong, code, "12345x"];
      assert.ok(printed.length > 0);
      // Row ids are random letters and digits, so a 6-digit code could turn up in one by chance.
      const logRows = JSON.stringify(rows(db, "authEvent").map(({ id: _id, ...row }) => row));
      const everything = [printed.join("\n"), logRows].join("\n");
      for (const secret of [...secrets, ...codes]) {
        assert.ok(!everything.includes(secret), `printed or logged: ${secret}`);
      }
      // The database holds the token's hash, the password's hash, and the key and codes encrypted.
      const database = JSON.stringify(db);
      for (const secret of secrets) {
        assert.ok(!database.includes(secret), `stored: ${secret}`);
      }
    } finally {
      await harness.api.close();
    }
  });
});
