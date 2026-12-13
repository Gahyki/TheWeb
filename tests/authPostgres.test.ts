import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, describe, test } from "node:test";
import { createPool } from "../server/betterAuth.js";
import { beginTotpEnrollment, finishTotpEnrollment, resetOwner } from "../scripts/ownerSetup.js";
import { takeSignInBudget } from "../server/signInBudget.js";
import {
  cookieHeader,
  cookiesOf,
  NEW_PASSWORD,
  OWNER_EMAIL,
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

  before(async () => {
    if (!pool || !databaseUrl || !["localhost", "127.0.0.1"].includes(new URL(databaseUrl).hostname)) {
      throw new Error("TEST_DATABASE_URL must be set to a local database.");
    }
    await pool.query(await readFile(new URL("../db/migrations/0001_better_auth.sql", import.meta.url), "utf8"));
    harness = await startAuthApi(pool);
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

    const marked = await pool?.query('select "twoFactorVerified" from "session"');
    assert.deepEqual(marked?.rows.map((row) => row.twoFactorVerified), [true, true]);
    // Better Auth's per-IP rows only, not the sign-in budget's.
    const limits = await pool?.query('select count(*)::int as rows from "rateLimit" where key not like $1', ["global|%"]);
    assert.ok((limits?.rows[0].rows ?? 0) > 0);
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

  test("a reset deletes the owner's rows and sets the account up again", async () => {
    const oldUser = await pool?.query('select id from "user"');
    const prompts = resetPrompts(async () => NEW_PASSWORD);
    assert.equal(await resetOwner(harness.scriptAuth, OWNER_EMAIL, prompts), NEW_PASSWORD);
    assert.equal(printedRecord(prompts.said[0]).sessions.length, 2);
    // Nothing changed during the prompts, so the record isn't printed again.
    assert.equal(prompts.said.length, 2);
    const left = await pool?.query(
      'select (select count(*) from "session")::int as sessions, (select count(*) from "twoFactor")::int as "twoFactors",' +
        ' (select count(*) from "account")::int as accounts, (select id from "user") as id',
    );
    const { id, ...counts } = left?.rows[0] ?? {};
    assert.deepEqual(counts, { sessions: 0, twoFactors: 0, accounts: 1 });
    assert.notEqual(id, oldUser?.rows[0].id);
    const fresh = await beginTotpEnrollment(harness.scriptAuth, OWNER_EMAIL, NEW_PASSWORD);
    await finishTotpEnrollment(harness.scriptAuth, fresh, () => totpCode(fresh.totpURI));
    const step = cookieHeader(
      cookiesOf(await harness.post("/sign-in/email", { email: OWNER_EMAIL, password: NEW_PASSWORD })),
    );
    const signedIn = await harness.post("/two-factor/verify-totp", { code: totpCode(fresh.totpURI) }, { cookie: step });
    assert.equal((await harness.me(cookieHeader(cookiesOf(signedIn)))).status, 200);
  });
});
