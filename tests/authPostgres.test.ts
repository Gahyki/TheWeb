import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createPool } from "../server/betterAuth.js";
import { resetOwner } from "../scripts/ownerSetup.js";
import { takeSignInBudget } from "../server/signInBudget.js";
import {
  authEnv,
  cookieHeader,
  cookiesOf,
  midHour,
  migrations,
  NEW_PASSWORD,
  OWNER_EMAIL,
  OWNER_PASSWORD,
  printedRecord,
  resetPrompts,
  startAuthApi,
  totpCode,
} from "./authHarness.js";

// Opt-in locally, required in CI: TEST_DATABASE_URL must point at an EMPTY database on this machine.
const databaseUrl = process.env.TEST_DATABASE_URL;

describe("owner sign-in on Postgres", { skip: !databaseUrl && !process.env.GITHUB_ACTIONS && "TEST_DATABASE_URL is not set" }, () => {
  const pool = databaseUrl ? createPool(databaseUrl) : undefined;
  const twoFactorRow = async () =>
    (await pool?.query('select "failedVerificationCount", "lockedUntil" from "twoFactor"'))?.rows[0];
  const setFailures = (count: number) => pool?.query('update "twoFactor" set "failedVerificationCount" = $1', [count]);
  let harness: Awaited<ReturnType<typeof startAuthApi>>;
  const alerts: string[] = [];

  before(async () => {
    if (!pool || !databaseUrl || !["localhost", "127.0.0.1"].includes(new URL(databaseUrl).hostname)) {
      throw new Error("TEST_DATABASE_URL must be set to a local database.");
    }
    for (const sql of await migrations()) {
      await pool.query(sql);
    }
    harness = await startAuthApi(pool, authEnv(), undefined, async (subject) => {
      alerts.push(subject);
    });
  });
  after(async () => {
    await harness?.api.close();
    await pool?.end();
  });

  test("set-up, password + TOTP, backup code and the session marker all persist, and a correct code resets the count", async () => {
    const enrollment = await harness.setUpOwner();
    await setFailures(9);
    const totp = await harness.signIn({ path: "/two-factor/verify-totp", code: totpCode(enrollment.totpURI) });
    assert.equal((await harness.me(cookieHeader(totp.cookies))).status, 200);
    assert.equal((await twoFactorRow())?.failedVerificationCount, 0);
    await setFailures(9);
    const backup = await harness.signIn({ path: "/two-factor/verify-backup-code", code: enrollment.backupCodes[0] });
    assert.equal((await harness.me(cookieHeader(backup.cookies))).status, 200);
    assert.equal((await twoFactorRow())?.failedVerificationCount, 0);
    assert.deepEqual(alerts, ["Owner sign-in", "Owner sign-in"]);

    const marked = await pool?.query('select "twoFactorVerified" from "session"');
    assert.deepEqual(marked?.rows.map((row) => row.twoFactorVerified), [true, true]);
    // Better Auth's per-IP rows only, not the sign-in budget's.
    const limits = await pool?.query('select count(*)::int as rows from "rateLimit" where key not like $1', ["global|%"]);
    assert.ok((limits?.rows[0].rows ?? 0) > 0);
  });

  test("the sign-in log writes rows and counts refused requests in one row", async (t) => {
    const steps = await pool?.query('select path, status from "authEvent" where bucket is null order by "createdAt"');
    assert.deepEqual(
      steps?.rows.map((row) => [row.path, row.status]),
      [
        ["/sign-in/email", 200],
        ["/two-factor/verify-totp", 200],
        ["/sign-in/email", 200],
        ["/two-factor/verify-backup-code", 200],
      ],
    );
    // Sent at once, so instances race to create the one row.
    t.mock.timers.enable({ apis: ["Date"], now: midHour() });
    const answers = await Promise.all(
      Array.from({ length: 20 }, () =>
        harness.post("/sign-in/email", { email: OWNER_EMAIL, password: "not it" }, { ip: "198.51.100.88" }),
      ),
    );
    const limited = answers.filter((answer) => answer.status === 429).length;
    assert.ok(limited > 0);
    const refused = await pool?.query('select count from "authEvent" where bucket is not null');
    assert.deepEqual(refused?.rows.map((row) => row.count), [limited]);
  });

  test("wrong codes in one hour mail the owner once", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: midHour() });
    alerts.length = 0;
    const steps = [];
    for (let index = 0; index < 3; index += 1) {
      const step = await harness.post("/sign-in/email", { email: OWNER_EMAIL, password: OWNER_PASSWORD });
      steps.push(cookieHeader(cookiesOf(step)));
    }
    const answers = await Promise.all(
      steps.map((cookie) => harness.post("/two-factor/verify-totp", { code: "000000" }, { cookie })),
    );
    assert.deepEqual(
      await Promise.all(answers.map(async (answer) => (await answer.json()).code)),
      ["INVALID_CODE", "INVALID_CODE", "INVALID_CODE"],
    );
    assert.deepEqual(alerts, ["Wrong sign-in code"]);
    const kept = await pool?.query(`select count(*)::int as rows from "authEvent" where code = 'INVALID_CODE'`);
    assert.equal(kept?.rows[0].rows, 3);
  });

  test("wrong codes are counted on Postgres, the tenth locks the code step, and an ended lock clears", async (t) => {
    t.after(() => pool?.query('update "twoFactor" set "failedVerificationCount" = 0, "lockedUntil" = null'));
    await setFailures(9);
    const wrong = { path: "/two-factor/verify-backup-code", code: "not-a-backup-code" };
    assert.equal((await harness.signIn(wrong)).second.status, 401);
    assert.equal((await twoFactorRow())?.failedVerificationCount, 10);
    const locked = (await harness.signIn(wrong)).second;
    assert.equal(locked.status, 429);
    assert.equal((await locked.json()).code, "ACCOUNT_TEMPORARILY_LOCKED");

    await pool?.query('update "twoFactor" set "lockedUntil" = $1', [new Date(Date.now() - 60_000)]);
    assert.equal((await harness.signIn(wrong)).second.status, 401);
    assert.deepEqual(await twoFactorRow(), { failedVerificationCount: 1, lockedUntil: null });
  });

  test("the sign-in budget lets exactly its cap through when requests race", async () => {
    const now = Date.UTC(2030, 0, 1);
    const answers = await Promise.all(
      Array.from({ length: 30 }, () => takeSignInBudget(harness.scriptAuth, { perMinute: 20, perHour: 40 }, now)),
    );
    assert.equal(answers.filter((answer) => answer === undefined).length, 20);
  });

  test("a reset deletes the owner's rows, keeps the sign-in log, and sets the account up again", async () => {
    const logRows = async () => (await pool?.query('select count(*)::int as rows from "authEvent"'))?.rows[0].rows;
    const logged = await logRows();
    assert.ok(logged > 0);
    const oldUser = await pool?.query('select id from "user"');
    const prompts = resetPrompts(async () => NEW_PASSWORD);
    assert.equal(await resetOwner(harness.scriptAuth, harness.config, prompts), NEW_PASSWORD);
    assert.equal(printedRecord(prompts.said[0]).sessions.length, 2);
    // Nothing changed during the prompts, so the record isn't printed again.
    assert.match(prompts.said.slice(1).join("\n"), /^\nDatabase: [^\n]*\nDeleting the account/);
    const left = await pool?.query(
      'select (select count(*) from "session")::int as sessions, (select count(*) from "twoFactor")::int as "twoFactors",' +
        ' (select count(*) from "account")::int as accounts, (select id from "user") as id',
    );
    const { id, ...counts } = left?.rows[0] ?? {};
    assert.deepEqual(counts, { sessions: 0, twoFactors: 0, accounts: 1 });
    assert.notEqual(id, oldUser?.rows[0].id);
    assert.equal(await logRows(), logged);
    const fresh = await harness.enrollOwner(NEW_PASSWORD);
    const { cookies } = await harness.signIn(
      { path: "/two-factor/verify-totp", code: totpCode(fresh.totpURI) },
      { password: NEW_PASSWORD },
    );
    assert.equal((await harness.me(cookieHeader(cookies))).status, 200);
  });
});
