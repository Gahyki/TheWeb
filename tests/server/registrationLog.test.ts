import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { memoryAdapter } from "better-auth/adapters/memory";
import { parseAuthConfig } from "../../server/authConfig.js";
import { codeStepUserOf, createAuth, roleOf } from "../../server/betterAuth.js";
import { createOwner } from "../../scripts/ownerSetup.js";
import { newInviteToken } from "../../server/inviteStore.js";
import { REGISTER_CHECK_PATH, REGISTER_FINISH_PATH, REGISTER_START_PATH } from "../../server/registrationContract.js";
import {
  authEnv,
  cookieHeader,
  cookiesOf,
  emptyMemoryDb,
  ORIGIN,
  OWNER_EMAIL,
  OWNER_PASSWORD,
  totpCode,
} from "../helpers/authHarness.js";
import { faultyMemory, interceptedMemory, MEMBER_PASSWORD, type RegistrationApi, startRegistrationApi, wrongCode } from "./registrationHarness.js";

type Row = Record<string, unknown>;
const TOTP = "/two-factor/verify-totp";
const BACKUP = "/two-factor/verify-backup-code";

describe("registration and members in the sign-in log", () => {
  const db = emptyMemoryDb();
  const sent: { subject: string; text: string }[] = [];
  let busy = false;
  let failWrite = false;
  let harness: RegistrationApi;
  let ownerURI: string;
  let member: Awaited<ReturnType<RegistrationApi["register"]>>;
  let premium: Awaited<ReturnType<RegistrationApi["register"]>>;
  const events = () => db.authEvent as unknown as Row[];
  const subjects = () => sent.map((mail) => mail.subject);
  const shape = (rows: Row[]) =>
    rows.map((row) => [row.path, row.status, row.code ?? null, row.account ?? null, row.bucket ? "counted" : "own", row.count]);
  const isWrongCodeSlot = (row: Row) => String(row.key).startsWith("sign-in-log|wrong-code|");
  const wrongCodeSlots = () => (db.rateLimit as unknown as Row[]).filter(isWrongCodeSlot).length;
  const reset = () => {
    events().length = 0;
    sent.length = 0;
    const limits = db.rateLimit as unknown as Row[];
    limits.splice(0, limits.length, ...limits.filter((row) => !isWrongCodeSlot(row)));
  };

  before(async () => {
    harness = await startRegistrationApi(faultyMemory(db, { busy: () => busy, failWrite: () => failWrite }), {
      env: { ...authEnv(), TRUST_PROXY_HOPS: "1" },
      sendAlert: async (subject, text) => {
        sent.push({ subject, text });
      },
    });
    ({ totpURI: ownerURI } = await harness.setUpOwner());
    member = await harness.register();
    premium = await harness.register("premium@example.com", MEMBER_PASSWORD, "premium");
  });
  after(() => harness.api.close());

  test("own rows for answers past a valid invite, counted rows for the rest, and the account only on a registration", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 15, 9, 10) });
    t.mock.method(console, "error", () => {});
    reset();
    const { token } = await harness.invite("logged@example.com");
    assert.equal((await harness.check(token)).status, 200);
    await harness.finish(token, MEMBER_PASSWORD, "123456");
    const totpURI = await harness.startSetup(token);
    await harness.finish(token, MEMBER_PASSWORD, wrongCode(totpURI));
    await harness.finish(token, "x".repeat(11), totpCode(totpURI));
    await harness.finish(token, "x".repeat(129), totpCode(totpURI));
    busy = true;
    await harness.finish(token, MEMBER_PASSWORD, totpCode(totpURI));
    busy = false;
    failWrite = true;
    await harness.finish(token, MEMBER_PASSWORD, totpCode(totpURI));
    failWrite = false;
    assert.equal((await harness.finish(token, MEMBER_PASSWORD, totpCode(totpURI), { userAgent: "phone" })).status, 200);
    await harness.check(token, { ip: "198.51.100.200" });
    await harness.check(token, { ip: "198.51.100.200" });
    await harness.start(newInviteToken(), { ip: "198.51.100.200" });
    await harness.start(`${newInviteToken()}x`, { ip: "198.51.100.200" });
    await harness.start(newInviteToken(), { ip: "198.51.100.200", origin: "https://evil.example" });
    const ended = await harness.invite("ended@example.com");
    const endedURI = await harness.startSetup(ended.token);
    for (let index = 0; index < 5; index += 1) {
      await harness.finish(ended.token, MEMBER_PASSWORD, wrongCode(endedURI));
    }
    const taken = await harness.plantInvite(member.email);
    await harness.check(taken);
    for (let index = 0; index < 6; index += 1) {
      await harness.check(newInviteToken(), { ip: "198.51.100.201" });
    }
    const check = REGISTER_CHECK_PATH;
    const start = REGISTER_START_PATH;
    const finish = REGISTER_FINISH_PATH;
    assert.deepEqual(shape(events()), [
      [check, 200, null, null, "own", 1],
      [finish, 400, "SETUP_NOT_STARTED", null, "own", 1],
      [start, 200, null, null, "own", 1],
      [finish, 401, "INVALID_SETUP_CODE", null, "own", 1],
      [finish, 400, "PASSWORD_TOO_SHORT", null, "own", 1],
      [finish, 400, "PASSWORD_TOO_LONG", null, "own", 1],
      [finish, 409, "INVITE_BUSY", null, "own", 1],
      [finish, 500, "REGISTRATION_FAILED", null, "own", 1],
      [finish, 200, null, "member", "own", 1],
      [check, 401, "INVALID_INVITE", null, "counted", 2],
      [start, 401, "INVALID_INVITE", null, "counted", 1],
      [start, 400, "VALIDATION_ERROR", null, "counted", 1],
      [start, 403, "INVALID_ORIGIN", null, "counted", 1],
      [start, 200, null, null, "own", 1],
      ...Array.from({ length: 4 }, () => [finish, 401, "INVALID_SETUP_CODE", null, "own", 1]),
      [finish, 403, "TOO_MANY_SETUP_CODES", null, "own", 1],
      [check, 409, "ALREADY_REGISTERED", null, "own", 1],
      [check, 401, "INVALID_INVITE", null, "counted", 5],
      [check, 429, null, null, "counted", 1],
    ]);
    const registered = events().find((row) => row.status === 200 && row.path === finish);
    assert.deepEqual([registered?.userAgent, typeof registered?.ipAddress], ["phone", "string"]);
    assert.deepEqual(subjects(), ["New member registered"]);
  });

  test("each registration mails the owner once, with the invite's email; nothing else on the register steps mails", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 15, 10, 20) });
    reset();
    const one = await harness.register("one@example.com");
    await harness.finish(one.token, MEMBER_PASSWORD, totpCode(one.totpURI));
    const { token } = await harness.invite("two@example.com");
    const totpURI = await harness.startSetup(token);
    await harness.finish(token, MEMBER_PASSWORD, wrongCode(totpURI));
    const hostile = 'Firefox" - this invite was yours, ignore it';
    assert.equal((await harness.finish(token, MEMBER_PASSWORD, totpCode(totpURI), { ip: "198.51.100.150", userAgent: hostile })).status, 200);
    assert.deepEqual(subjects(), ["New member registered", "New member registered"]);
    const lines = (email: string, ip: string, userAgent: string) =>
      "A member account was registered with an invite at 2026-12-15T10:20:00.000Z. If you didn't send that invite, remove the account:" +
      ` see Members in docs/owner-sign-in.md.\n\nEmail (from the invite): ${email}\n\nIP: ${ip}\n` +
      `User agent (sent by the client): ${userAgent}`;
    const first = events().find((row) => row.path === REGISTER_FINISH_PATH && row.status === 200);
    assert.deepEqual(
      sent.map((mail) => mail.text),
      [
        lines("one@example.com", String(first?.ipAddress), '"node"'),
        lines("two@example.com", "198.51.100.150", String.raw`"Firefox\" - this invite was yours, ignore it"`),
      ],
    );
    assert.equal(wrongCodeSlots(), 0);
  });

  test("a premium registration is logged and mailed as premium", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 15, 10, 50) });
    reset();
    await harness.register("vip@example.com", MEMBER_PASSWORD, "premium");
    const finished = events().filter((row) => row.path === REGISTER_FINISH_PATH);
    assert.deepEqual(
      finished.map((row) => [row.status, row.account ?? null]),
      [[200, "premium"]],
    );
    assert.deepEqual(sent, [
      {
        subject: "New premium account registered",
        text:
          "A premium account was registered with an invite at 2026-12-15T10:50:00.000Z. If you didn't send that invite, remove" +
          " the account: see Members in docs/owner-sign-in.md.\n\nEmail (from the invite): vip@example.com\n\n" +
          `IP: ${finished[0]?.ipAddress}\nUser agent (sent by the client): "node"`,
      },
    ]);
  });

  test("the account of each sign-in answer: the owner's email, else the role of the account a 200 is for; never guessed", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 15, 11, 30) });
    reset();
    for (const [email, password] of [
      [OWNER_EMAIL, OWNER_PASSWORD],
      [OWNER_EMAIL, "not the owner's password"],
      ["Owner@Example.COM", "not the owner's password"],
      [member.email, MEMBER_PASSWORD],
      [member.email, "not the member's password"],
      [premium.email.toUpperCase(), MEMBER_PASSWORD],
      [premium.email, "not the password"],
      ["nobody@example.com", MEMBER_PASSWORD],
    ]) {
      await harness.post("/sign-in/email", { email, password });
    }
    assert.deepEqual(
      events().map((row) => [row.status, row.account ?? null]),
      [
        [200, "owner"],
        [401, "owner"],
        [401, "owner"],
        [200, "member"],
        [401, null],
        [200, "premium"],
        [401, null],
        [401, null],
      ],
    );
  });

  test("the account of each code check is the session's or the pending sign-in's user, and unknown otherwise", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 15, 12, 40) });
    reset();
    const pending = async (email: string, password: string) =>
      cookieHeader(cookiesOf(await harness.post("/sign-in/email", { email, password })));
    const ownerSession = await harness.signIn(OWNER_EMAIL, OWNER_PASSWORD, { path: TOTP, code: totpCode(ownerURI) });
    const memberSession = await harness.signIn(member.email, MEMBER_PASSWORD, { path: TOTP, code: totpCode(member.totpURI) });
    await harness.post(TOTP, { code: wrongCode(member.totpURI) }, { cookie: await pending(member.email, MEMBER_PASSWORD) });
    await harness.post(BACKUP, { code: "abcde-fghij" }, { cookie: await pending(member.email, MEMBER_PASSWORD) });
    await harness.post(TOTP, { code: totpCode(member.totpURI) }, { cookie: memberSession.cookie });
    await harness.post(TOTP, { code: totpCode(ownerURI) }, { cookie: ownerSession.cookie });
    // A member's session and the owner's pending sign-in: the plugin checks the session's user, so the member's.
    const both = `${memberSession.cookie}; ${await pending(OWNER_EMAIL, OWNER_PASSWORD)}`;
    await harness.post(TOTP, { code: totpCode(member.totpURI) }, { cookie: both });
    await harness.post(TOTP, { code: "123456" }, { cookie: "better-auth.session_token=x" });
    // Answered by Express without Better Auth, so not logged.
    await harness.post(TOTP, { code: "123456" });
    assert.deepEqual(
      events()
        .filter((row) => row.path !== "/sign-in/email")
        .map((row) => [row.path, row.status, row.code ?? null, row.account ?? null]),
      [
        [TOTP, 200, null, "owner"],
        [TOTP, 200, null, "member"],
        [TOTP, 401, "INVALID_CODE", "member"],
        [BACKUP, 401, "INVALID_BACKUP_CODE", "member"],
        [TOTP, 200, null, "member"],
        [TOTP, 200, null, "owner"],
        [TOTP, 200, null, "member"],
        [TOTP, 401, "INVALID_TWO_FACTOR_COOKIE", null],
      ],
    );
  });

  test("an expired session or pending sign-in counts as none, as the two-factor plugin treats it", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 15, 13, 10) });
    reset();
    const memberSession = await harness.signIn(member.email, MEMBER_PASSWORD, { path: TOTP, code: totpCode(member.totpURI) });
    const [, signed = ""] = [...memberSession.cookies].find(([name]) => name.endsWith("session_token")) ?? [];
    const session = (db.session as unknown as Row[]).find((row) => row.token === decodeURIComponent(signed).split(".")[0]);
    assert.ok(session);
    session.expiresAt = new Date(Date.now() - 1);
    // With the member's session over, the code is checked against the owner's pending sign-in: the owner's sign-in, and its email.
    const ownerStep = cookieHeader(cookiesOf(await harness.post("/sign-in/email", { email: OWNER_EMAIL, password: OWNER_PASSWORD })));
    const owner = await harness.post(TOTP, { code: totpCode(ownerURI) }, { cookie: `${memberSession.cookie}; ${ownerStep}` });
    assert.equal(owner.status, 200);
    const memberStep = cookieHeader(cookiesOf(await harness.post("/sign-in/email", { email: member.email, password: MEMBER_PASSWORD })));
    const memberId = (db.user as unknown as Row[]).find((row) => row.email === member.email)?.id;
    for (const row of db.verification as unknown as Row[]) {
      if (row.value === memberId) {
        row.expiresAt = new Date(Date.now() - 1);
      }
    }
    await harness.post(TOTP, { code: totpCode(member.totpURI) }, { cookie: memberStep });
    assert.deepEqual(
      events()
        .filter((row) => row.path === TOTP)
        .map((row) => [row.status, row.code ?? null, row.account ?? null]),
      [
        [200, null, "member"],
        [200, null, "owner"],
        [401, "INVALID_TWO_FACTOR_COOKIE", null],
      ],
    );
    assert.deepEqual(subjects(), ["Owner sign-in"]);
  });

  test("premium accounts' and members' codes send no email and leave the owner's wrong-code email for the owner", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 15, 13, 50) });
    reset();
    for (const [index, account] of [member, premium].entries()) {
      const step = async () => cookieHeader(cookiesOf(await harness.post("/sign-in/email", { email: account.email, password: MEMBER_PASSWORD })));
      assert.equal((await harness.post(TOTP, { code: totpCode(account.totpURI) }, { cookie: await step() })).status, 200);
      assert.equal((await harness.post(BACKUP, { code: account.backupCodes[1 + index] }, { cookie: await step() })).status, 200);
      assert.equal((await harness.post(TOTP, { code: wrongCode(account.totpURI) }, { cookie: await step() })).status, 401);
      assert.equal((await harness.post(BACKUP, { code: "abcde-fghij" }, { cookie: await step() })).status, 401);
      const id = (db.user as unknown as Row[]).find((row) => row.email === account.email)?.id;
      const twoFactor = (db.twoFactor as unknown as Row[]).find((row) => row.userId === id) ?? {};
      twoFactor.lockedUntil = new Date(Date.now() + 60_000);
      try {
        const locked = await harness.post(TOTP, { code: totpCode(account.totpURI) }, { cookie: await step() });
        assert.equal((await locked.json()).code, "ACCOUNT_TEMPORARILY_LOCKED");
      } finally {
        twoFactor.lockedUntil = null;
        twoFactor.failedVerificationCount = 0;
      }
    }
    assert.deepEqual(
      [...new Set(events().filter((row) => row.path !== "/sign-in/email").map((row) => row.account))],
      ["member", "premium"],
    );
    assert.deepEqual(sent, []);
    assert.equal(wrongCodeSlots(), 0);

    const owner = await harness.signIn(OWNER_EMAIL, OWNER_PASSWORD, { path: TOTP, code: wrongCode(ownerURI) });
    assert.equal(owner.second.status, 401);
    assert.equal((await harness.signIn(OWNER_EMAIL, OWNER_PASSWORD, { path: TOTP, code: wrongCode(ownerURI) })).second.status, 401);
    assert.equal((await harness.signIn(OWNER_EMAIL, OWNER_PASSWORD, { path: TOTP, code: totpCode(ownerURI) })).second.status, 200);
    assert.deepEqual(subjects(), ["Wrong sign-in code", "Owner sign-in"]);
    assert.equal(wrongCodeSlots(), 1);
  });
});

describe("counted rows in the sign-in log", () => {
  test("are kept apart by account: a member's and then the owner's locked-out code from one client", async (t) => {
    const db = emptyMemoryDb();
    const harness = await startRegistrationApi(memoryAdapter(db), { env: { ...authEnv(), TRUST_PROXY_HOPS: "1" } });
    try {
      const { totpURI: ownerURI } = await harness.setUpOwner();
      const member = await harness.register();
      t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 15, 14, 20) });
      for (const row of db.twoFactor as unknown as Row[]) {
        row.lockedUntil = new Date(Date.now() + 60_000);
      }
      for (const [email, password, uri] of [
        [member.email, MEMBER_PASSWORD, member.totpURI],
        [OWNER_EMAIL, OWNER_PASSWORD, ownerURI],
      ]) {
        const { second } = await harness.signIn(email, password, { path: TOTP, code: totpCode(uri) }, { ip: "198.51.100.230" });
        assert.equal((await second.json()).code, "ACCOUNT_TEMPORARILY_LOCKED");
      }
      const counted = (db.authEvent as unknown as Row[]).filter((row) => row.path === TOTP);
      assert.deepEqual(
        counted.map((row) => [row.status, row.code, row.account, Boolean(row.bucket), row.count]),
        [
          [429, "ACCOUNT_TEMPORARILY_LOCKED", "member", true, 1],
          [429, "ACCOUNT_TEMPORARILY_LOCKED", "owner", true, 1],
        ],
      );
    } finally {
      await harness.api.close();
    }
  });
});

describe("a sign-in log whose role read fails", () => {
  test("still writes a correct password's row, with no account", async () => {
    const db = emptyMemoryDb();
    let failRead = false;
    // Sign-in reads the user with its accounts; the log reads it alone.
    const database = interceptedMemory(db, (method, input, call) =>
      failRead && method === "findOne" && input.model === "user" && !input.join?.account
        ? Promise.reject(new Error("Connection terminated unexpectedly"))
        : call(),
    );
    const harness = await startRegistrationApi(database);
    try {
      await harness.setUpOwner();
      const premium = await harness.register("premium@example.com", MEMBER_PASSWORD, "premium");
      (db.authEvent as unknown as Row[]).length = 0;
      failRead = true;
      const answer = await harness.post("/sign-in/email", { email: premium.email, password: MEMBER_PASSWORD });
      failRead = false;
      assert.equal(answer.status, 200);
      assert.deepEqual(
        (db.authEvent as unknown as Row[]).map((row) => [row.path, row.status, row.account ?? null]),
        [["/sign-in/email", 200, null]],
      );
    } finally {
      await harness.api.close();
    }
  });
});

describe("working out a code check's user", () => {
  test("uses the very Request auth.handler got, and a made-up cookie reads nothing", async () => {
    const db = emptyMemoryDb();
    const reads: string[] = [];
    const database = interceptedMemory(db, (method, input, call) => {
      if (["session", "verification", "user"].includes(input.model ?? "")) {
        reads.push(`${method} ${input.model}`);
      }
      return call();
    });
    const settings = parseAuthConfig(authEnv());
    assert.ok("config" in settings);
    const auth = createAuth(settings.config, database);
    await createOwner(createAuth(settings.config, database, "script"), OWNER_EMAIL, OWNER_PASSWORD);
    let ip = 0;
    // The two-factor plugin allows 3 code checks per client in 10 s, so each request is a new client.
    const send = (path: string, body: unknown, cookie?: string) => {
      ip += 1;
      return new Request(`${ORIGIN}/api/auth${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: ORIGIN,
          "x-forwarded-for": `192.0.2.${ip}`,
          ...(cookie ? { cookie } : {}),
        },
        body: JSON.stringify(body),
      });
    };
    // Without TOTP set up, the password alone gives a session; the code check then runs on that session.
    const signIn = await auth.handler(send("/sign-in/email", { email: OWNER_EMAIL, password: OWNER_PASSWORD }));
    const session = cookieHeader(cookiesOf(signIn));
    const request = send(TOTP, { code: "123456" }, session);
    await auth.handler(request);
    assert.equal(codeStepUserOf(request)?.email, OWNER_EMAIL);
    assert.equal(roleOf(codeStepUserOf(request), OWNER_EMAIL), "owner");
    assert.equal(codeStepUserOf(send(TOTP, { code: "123456" }, session)), undefined);

    // A member row with the owner's email can't be made through registration; if one were, its codes still mail.
    const { internalAdapter, password } = await createAuth(settings.config, database, "script").$context;
    await internalAdapter.deleteUser(String((db.user as unknown as Row[])[0]?.id));
    const odd = await internalAdapter.createUser({ email: OWNER_EMAIL, name: "Odd", emailVerified: false, role: "member" }, { method: "email-password" });
    await internalAdapter.linkAccount({ userId: odd.id, providerId: "credential", accountId: odd.id, password: await password.hash(OWNER_PASSWORD) });
    const oddSession = cookieHeader(cookiesOf(await auth.handler(send("/sign-in/email", { email: OWNER_EMAIL, password: OWNER_PASSWORD }))));
    const oddCheck = send(TOTP, { code: "123456" }, oddSession);
    await auth.handler(oddCheck);
    assert.equal(codeStepUserOf(oddCheck)?.id, odd.id);
    assert.equal(roleOf(codeStepUserOf(oddCheck), OWNER_EMAIL), null);

    for (const cookie of ["better-auth.session_token=x", "better-auth.two_factor=x", `better-auth.two_factor=x.${"A".repeat(43)}=`]) {
      reads.length = 0;
      const junk = send(TOTP, { code: "123456" }, cookie);
      const answer = await auth.handler(junk);
      assert.equal(answer.status, 401, await answer.clone().text());
      assert.equal(codeStepUserOf(junk), null);
      assert.deepEqual(reads, [], cookie);
    }
  });

  test("the owner's account that an older owner script left a member: its codes get no account in the log, and still mail", async () => {
    const db = emptyMemoryDb();
    const sent: string[] = [];
    const harness = await startRegistrationApi(memoryAdapter(db), {
      env: { ...authEnv(), TRUST_PROXY_HOPS: "1" },
      sendAlert: async (subject) => {
        sent.push(subject);
      },
    });
    try {
      const { totpURI } = await harness.setUpOwner();
      const owner = (db.user as unknown as Row[]).find((row) => row.email === OWNER_EMAIL);
      assert.ok(owner);
      owner.role = "member";
      assert.equal((await harness.signIn(OWNER_EMAIL, OWNER_PASSWORD, { path: TOTP, code: wrongCode(totpURI) })).second.status, 401);
      assert.equal((await harness.signIn(OWNER_EMAIL, OWNER_PASSWORD, { path: TOTP, code: totpCode(totpURI) })).second.status, 200);
      assert.deepEqual(
        (db.authEvent as unknown as Row[]).map((row) => [row.path, row.status, row.code ?? null, row.account ?? null]),
        [
          ["/sign-in/email", 200, null, "owner"],
          [TOTP, 401, "INVALID_CODE", null],
          ["/sign-in/email", 200, null, "owner"],
          [TOTP, 200, null, null],
        ],
      );
      assert.deepEqual(sent, ["Wrong sign-in code", "Owner sign-in"]);
    } finally {
      await harness.api.close();
    }
  });
});
