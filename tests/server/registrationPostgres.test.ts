import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, afterEach, beforeEach, describe, test } from "node:test";
import { inspect } from "node:util";
import { listInvites, newInviteToken, type OpenInvite, readInvite } from "../../server/inviteStore.js";
import { REGISTER_FINISH_PATH, REGISTER_START_PATH, setupKeyOf } from "../../server/registrationContract.js";
import { authEnv, cookieHeader, cookiesOf, OWNER_EMAIL, OWNER_PASSWORD, totpCode } from "../helpers/authHarness.js";
import { freshDatabase, skipPostgres } from "../helpers/postgresHarness.js";
import {
  checkCancelWhileInUse,
  codeOf,
  MEMBER_EMAIL,
  MEMBER_PASSWORD,
  type RegistrationApi,
  startRegistrationApi,
  wrongCode,
} from "./registrationHarness.js";

describe("registration on Postgres", { skip: skipPostgres }, () => {
  let database: Awaited<ReturnType<typeof freshDatabase>> | undefined;
  let harness: RegistrationApi | undefined;
  let owner: Awaited<ReturnType<RegistrationApi["setUpOwner"]>> | undefined;
  const query = async (sql: string, values: unknown[] = []) => {
    assert.ok(database);
    return (await database.pool.query(sql, values)).rows;
  };
  const accounts = (email: string) =>
    query(
      `select u."role", u."twoFactorEnabled", t."verified", a."providerId"
       from "user" u left join "twoFactor" t on t."userId" = u."id" left join "account" a on a."userId" = u."id"
       where u."email" = $1`,
      [email],
    );

  beforeEach(async () => {
    database = await freshDatabase();
    harness = await startRegistrationApi(database.pool, { env: { ...authEnv(), TRUST_PROXY_HOPS: "1" } });
    owner = await harness.setUpOwner();
  });
  afterEach(async () => {
    await harness?.api.close();
    await database?.drop();
  });

  test("a member registers and signs in, and the stored rows meet the role rules", async () => {
    assert.ok(harness);
    const member = await harness.register();
    assert.deepEqual(await accounts(MEMBER_EMAIL), [{ role: "member", twoFactorEnabled: true, verified: true, providerId: "credential" }]);
    assert.deepEqual(await query('select "role" from "user" order by "role"'), [{ role: "member" }, { role: "owner" }]);
    assert.deepEqual(await query(`select "id" from "verification" where "value" like '{"kind":"invite",%'`), []);
    const signedIn = await harness.signIn(member.email, member.password, { path: "/two-factor/verify-totp", code: totpCode(member.totpURI) });
    assert.deepEqual(await (await harness.me(signedIn.cookie)).json(), { email: MEMBER_EMAIL, role: "member", menu: [{ path: "/sandbox", label: "Sandbox" }] });
    const backup = await harness.signIn(member.email, member.password, { path: "/two-factor/verify-backup-code", code: member.backupCodes[0] });
    assert.equal((await harness.me(backup.cookie)).status, 200);
    const events = await query(`select "path", "status", "account" from "authEvent" where "path" like '/register/%' order by "createdAt"`);
    assert.deepEqual(
      events.map((row) => [row.path, row.status, row.account]),
      [
        ["/register/start", 200, null],
        ["/register/finish", 200, "member"],
      ],
    );
  });

  test("the docs' SQL signs a member out, then removes them with their rows, for an email typed with capitals", async () => {
    assert.ok(harness && owner && database);
    const docs = await readFile(new URL("../../docs/owner-sign-in.md", import.meta.url), "utf8");
    const [signOut] = docs.match(/delete from "session" where [^`]*/) ?? [];
    const [remove] = docs.match(/delete from "user" where [^`]*/) ?? [];
    assert.ok(signOut && remove, "the docs' SQL is missing");
    const { pool } = database;
    const api = harness;
    const run = async (sql: string, email: string) => (await pool.query(sql.replace("someone@example.com", email))).rowCount;
    const typed = "Member@Example.com";
    const member = await api.register();
    const [{ id }] = await query('select "id" from "user" where "email" = $1', [MEMBER_EMAIL]);
    const ownerIn = await api.signIn(OWNER_EMAIL, OWNER_PASSWORD, { path: "/two-factor/verify-totp", code: totpCode(owner.totpURI) });
    const memberIn = await api.signIn(member.email, member.password, { path: "/two-factor/verify-backup-code", code: member.backupCodes[0] });
    /** A sign-in past the password, waiting for its code: the cookie that carries it. */
    const waitingSignIn = async () => cookieHeader(cookiesOf(await api.post("/sign-in/email", { email: member.email, password: member.password })));
    const backupCode = (code: string, cookie: string) => api.post("/two-factor/verify-backup-code", { code }, { cookie });

    const waiting = await waitingSignIn();
    assert.equal(await run(signOut, OWNER_EMAIL), 0);
    assert.equal(await run(signOut, typed), 1);
    assert.equal((await api.me(memberIn.cookie)).status, 401);
    const finished = await backupCode(member.backupCodes[1], waiting);
    assert.equal(finished.status, 200);

    const waitingAgain = await waitingSignIn();
    assert.equal(await run(remove, OWNER_EMAIL), 0);
    assert.equal(await run(remove, typed), 1);
    assert.equal((await api.me(cookieHeader(cookiesOf(finished)))).status, 401);
    assert.equal((await backupCode(member.backupCodes[2], waitingAgain)).status, 401);
    for (const table of ["session", "account", "twoFactor"]) {
      assert.equal((await pool.query(`select 1 from "${table}" where "userId" = $1`, [id])).rowCount, 0, table);
    }
    assert.equal((await api.me(ownerIn.cookie)).status, 200);
  });

  test("a premium invite registers a premium account on Postgres, logged as premium; the docs' SQL shows its role, signs it out and removes it", async () => {
    assert.ok(harness && database);
    const email = "premium@example.com";
    const premium = await harness.register(email, MEMBER_PASSWORD, "premium");
    assert.deepEqual(await accounts(email), [{ role: "premium", twoFactorEnabled: true, verified: true, providerId: "credential" }]);
    assert.deepEqual(await query(`select "account" from "authEvent" where "path" = '/register/finish'`), [{ account: "premium" }]);
    const signedIn = await harness.signIn(email, MEMBER_PASSWORD, { path: "/two-factor/verify-totp", code: totpCode(premium.totpURI) });
    assert.deepEqual(await (await harness.me(signedIn.cookie)).json(), { email, role: "premium", menu: [{ path: "/sandbox", label: "Sandbox" }] });

    const docs = await readFile(new URL("../../docs/owner-sign-in.md", import.meta.url), "utf8");
    const [signOut] = docs.match(/delete from "session" where [^`]*/) ?? [];
    const [remove] = docs.match(/delete from "user" where [^`]*/) ?? [];
    const [role] = docs.match(/select "role" from "user" where [^`]*/) ?? [];
    assert.ok(signOut && remove && role, "the docs' SQL is missing");
    const { pool } = database;
    assert.deepEqual((await pool.query(role.replace("someone@example.com", "Premium@Example.com"))).rows, [{ role: "premium" }]);
    const run = async (sql: string, address: string) => (await pool.query(sql.replace("someone@example.com", address))).rowCount;
    assert.equal(await run(signOut, email), 1);
    assert.equal((await harness.me(signedIn.cookie)).status, 401);
    assert.equal(await run(remove, OWNER_EMAIL), 0);
    assert.equal(await run(remove, "Premium@Example.com"), 1);
    assert.deepEqual(await accounts(email), []);
  });

  test("extra body fields set nothing: the account is the invited email, a member, with two-factor on", async () => {
    assert.ok(harness);
    const email = "extra-fields@example.com";
    const { token } = await harness.invite(email);
    const extra = { role: "owner", email: "other@example.com", twoFactorEnabled: false, emailVerified: true, name: "x", id: "fixed-id" };
    const started = await harness.post(REGISTER_START_PATH, { ...extra, token });
    assert.equal(started.status, 200);
    const { totpURI } = await started.json();
    const finished = await harness.post(REGISTER_FINISH_PATH, { ...extra, token, password: MEMBER_PASSWORD, code: totpCode(totpURI) });
    assert.equal(finished.status, 200);
    assert.equal((await finished.json()).email, email);
    assert.deepEqual(await query('select "name", "role", "emailVerified", "twoFactorEnabled" from "user" where "email" = $1', [email]), [
      { name: "Member", role: "member", emailVerified: false, twoFactorEnabled: true },
    ]);
    assert.deepEqual(await accounts(email), [{ role: "member", twoFactorEnabled: true, verified: true, providerId: "credential" }]);
    assert.deepEqual(await query(`select "email" from "user" where "email" = 'other@example.com' or "id" = 'fixed-id'`), []);
    assert.deepEqual(await query(`select count(*)::int as owners from "user" where "role" = 'owner'`), [{ owners: 1 }]);
  });

  test("cancel and replace end a link that is in use, and say so only when they did", async () => {
    assert.ok(harness);
    await checkCancelWhileInUse(harness);
  });

  test("of 5 finishes sent at once, exactly one registers", async () => {
    assert.ok(harness);
    const email = "racing@example.com";
    const { token } = await harness.invite(email);
    const totpURI = await harness.startSetup(token);
    const answers = await Promise.all(
      Array.from({ length: 5 }, () => harness?.finish(token, MEMBER_PASSWORD, totpCode(totpURI)) as Promise<Response>),
    );
    const codes = await Promise.all(answers.map(codeOf));
    assert.equal(codes.filter((code) => code === "200").length, 1, codes.join(" "));
    // A loser that reads the email after the winner commits is told it has an account.
    assert.ok(codes.every((code) => ["200", "INVITE_BUSY", "INVALID_INVITE", "ALREADY_REGISTERED"].includes(code)), codes.join(" "));
    assert.deepEqual(await accounts(email), [{ role: "member", twoFactorEnabled: true, verified: true, providerId: "credential" }]);
    assert.equal(await readInvite(harness.context, token), null);
  });

  test("a failed write rolls back the account and keeps the invite; nothing secret is printed; a retry works", async (t) => {
    assert.ok(harness);
    const printed: string[] = [];
    for (const method of ["log", "info", "warn", "error"] as const) {
      t.mock.method(console, method, (...args: unknown[]) => {
        printed.push(args.map((arg) => (typeof arg === "string" ? arg : inspect(arg, { depth: 6 }))).join(" "));
      });
    }
    const email = "rollback@example.com";
    const { token } = await harness.invite(email);
    const totpURI = await harness.startSetup(token);
    const before = await readInvite(harness.context, token);
    // Postgres checks a NOT VALID constraint on new rows only: the next twoFactor insert fails.
    await query('alter table "twoFactor" add constraint "test_fail_insert" check (false) not valid');
    try {
      const failed = await harness.finish(token, MEMBER_PASSWORD, totpCode(totpURI));
      assert.equal(failed.status, 500);
      assert.equal((await failed.json()).code, "REGISTRATION_FAILED");
    } finally {
      await query('alter table "twoFactor" drop constraint "test_fail_insert"');
    }
    assert.deepEqual(await accounts(email), []);
    assert.deepEqual(await readInvite(harness.context, token), before);
    assert.ok(printed.some((line) => line.includes('violates check constraint "test_fail_insert"')));
    const secret = setupKeyOf(totpURI) ?? "missing key";
    for (const value of [token, MEMBER_PASSWORD, secret, before?.record.setup?.secret ?? "missing"]) {
      assert.ok(!printed.join("\n").includes(value), "printed a secret");
    }
    const retried = await harness.finish(token, MEMBER_PASSWORD, totpCode(totpURI));
    assert.equal(retried.status, 200);
    assert.equal((await accounts(email)).length, 1);
  });

  test("a failed start write keeps the invite as it was, with its key and count, and a retry works", async (t) => {
    assert.ok(harness);
    t.mock.method(console, "error", () => {});
    const { token } = await harness.invite("start-rollback@example.com");
    const totpURI = await harness.startSetup(token);
    assert.equal(await codeOf(await harness.finish(token, MEMBER_PASSWORD, wrongCode(totpURI))), "INVALID_SETUP_CODE");
    const before = await readInvite(harness.context, token);
    // Refuses new rows with a setup, as a start writes; rows already there stay.
    await query(`alter table "verification" add constraint "test_fail_start" check ("value" not like '%"setup"%') not valid`);
    try {
      assert.equal((await harness.start(token)).status, 500);
    } finally {
      await query('alter table "verification" drop constraint "test_fail_start"');
    }
    assert.deepEqual(await readInvite(harness.context, token), before);
    const retried = await harness.startSetup(token);
    assert.equal(await codeOf(await harness.finish(token, MEMBER_PASSWORD, totpCode(retried))), "200");
  });

  test("wrong codes sent at once never lose a count: 4 are wrong, the 5th ends the invite", async () => {
    assert.ok(harness);
    const email = "wrong-race@example.com";
    const { token } = await harness.invite(email);
    const totpURI = await harness.startSetup(token);
    const codes: string[] = [];
    for (let batch = 0; batch < 10 && !codes.includes("TOO_MANY_SETUP_CODES"); batch += 1) {
      const answers = await Promise.all(
        Array.from({ length: 3 }, () => harness?.finish(token, MEMBER_PASSWORD, wrongCode(totpURI)) as Promise<Response>),
      );
      codes.push(...(await Promise.all(answers.map(codeOf))));
      const invites: OpenInvite[] = await listInvites(harness.context);
      const stillOpen = invites.find((invite) => invite.email === email);
      if (stillOpen) {
        assert.equal(stillOpen.wrongCodes, codes.filter((code) => code === "INVALID_SETUP_CODE").length, codes.join(" "));
      }
    }
    assert.equal(codes.filter((code) => code === "INVALID_SETUP_CODE").length, 4, codes.join(" "));
    assert.equal(codes.filter((code) => code === "TOO_MANY_SETUP_CODES").length, 1, codes.join(" "));
    assert.ok(codes.every((code) => ["INVALID_SETUP_CODE", "TOO_MANY_SETUP_CODES", "INVITE_BUSY", "INVALID_INVITE"].includes(code)));
    assert.equal(await readInvite(harness.context, token), null);
    assert.deepEqual(await accounts(email), []);
  });
});

describe("the registration budget on Postgres", { skip: skipPostgres }, () => {
  let database: Awaited<ReturnType<typeof freshDatabase>> | undefined;
  after(() => database?.drop());

  test("requests sent at once never get past the minute's budget", async (t) => {
    database = await freshDatabase();
    const { pool } = database;
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2030, 0, 1, 12, 0, 30) });
    const harness = await startRegistrationApi(pool, { registerBudget: { perMinute: 3, perHour: 100 } });
    try {
      const answers = await Promise.all(
        Array.from({ length: 10 }, (_, index) => harness.check(newInviteToken(), { ip: `203.0.113.${index + 1}` })),
      );
      const statuses = answers.map((answer) => answer.status).sort();
      assert.deepEqual(statuses, [401, 401, 401, ...Array.from({ length: 7 }, () => 429)]);
      const rows = (await pool.query(`select "key", "count" from "rateLimit" where "key" like 'global|/register|%' order by "key"`)).rows;
      assert.deepEqual(
        rows.map((row) => [row.key.split("|")[2], row.count]),
        [
          ["hour", 3],
          ["minute", 3],
        ],
      );
    } finally {
      await harness.api.close();
    }
  });
});
