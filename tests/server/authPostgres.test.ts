import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { after, before, describe, type TestContext, test } from "node:test";
import { UNREADABLE_MEMBER_TOTP_SECRET, UNREADABLE_TOTP_SECRET } from "../../server/authLog.js";
import { createAuth, createPool } from "../../server/betterAuth.js";
import { createInvite } from "../../server/inviteStore.js";
import { REGISTER_START_PATH } from "../../server/registrationContract.js";
import { decryptTotpSecret } from "../../server/totpSecret.js";
import { resetOwner, UNREADABLE_SECRET_STOP } from "../../scripts/ownerSetup.js";
import { takeBudget } from "../../server/signInBudget.js";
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
  startLiveSite,
  totpCode,
} from "../helpers/authHarness.js";
import { entryOf } from "../helpers/qrRead.js";

/**
 * Runs scripts/<name>.ts as npm would, typing `answers` at its prompts (a
 * function answers from the output so far): its exit code, output, and each
 * prompt it answered. It is killed after 30 s, so a prompt the test doesn't
 * answer fails it.
 */
function runScript(name: string, env: NodeJS.ProcessEnv, answers: (string | ((output: string) => string))[]) {
  const child = spawn(process.execPath, ["--import", "tsx", `scripts/${name}.ts`], {
    cwd: new URL("../..", import.meta.url),
    env,
    timeout: 30_000,
  });
  let output = "";
  let answered = 0;
  const asked: string[] = [];
  child.stdout.on("data", (chunk) => {
    output += chunk;
    if (String(chunk).endsWith(": ")) {
      // Piped, the typed answer isn't shown, so a prompt can follow the last one on its line.
      const since = output.slice(answered);
      asked.push(since.slice(since.lastIndexOf("\n") + 1));
      const answer = answers.shift() ?? "";
      child.stdin.write(`${typeof answer === "function" ? answer(output) : answer}\n`);
      answered = output.length;
    }
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });
  return new Promise<{ code: number | null; output: string; asked: string[] }>((resolve) => {
    child.on("close", (code) => resolve({ code, output, asked }));
  });
}

const NEW_SECRET_QUESTION = "Make a new BETTER_AUTH_SECRET? (yes/no): ";

/** The secret owner:reset shows on its own line before the delete, or "" if it shows none. */
const shownSecret = (output: string) => output.match(/\(nothing saves it; it shows again at the end\):\n\n([^\n]*)\n\n/)?.[1] ?? "";

// Opt-in locally, required in CI: TEST_DATABASE_URL must point at an EMPTY database on this machine.
const databaseUrl = process.env.TEST_DATABASE_URL;

// The tests run in order on one database, and each starts from the owner and members the one before left.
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
      Array.from({ length: 30 }, () => takeBudget(harness.scriptAuth, "/sign-in/email", { perMinute: 20, perHour: 40 }, now)),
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

  /** Registers `email` through a site with `secret`, so a site with that secret reads the member's TOTP secret. */
  const registerWith = async (t: TestContext, secret: string, email: string) => {
    const site = await startAuthApi(pool, { ...authEnv(), BETTER_AUTH_SECRET: secret });
    t.after(() => site.api.close());
    await site.registerMember(email, "a member's long passphrase");
  };
  /** Each member's user, TOTP secret and session count, to compare before and after. */
  const memberRows = async () =>
    (
      await pool?.query(
        'select u."id", u."email", f."secret", (select count(*)::int from "session" s where s."userId" = u."id") as "sessions"' +
          ` from "user" u join "twoFactor" f on f."userId" = u."id" where u."role" = 'member' order by u."email"`,
      )
    )?.rows;
  const lines = (errors: { mock: { calls: { arguments: unknown[] }[] } }, line: string) =>
    errors.mock.calls.filter((call) => call.arguments[0] === line).length;

  test("npm run owner:check signs in on the live site, and exits 1 when production or this terminal can't read the TOTP secret", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const sameSecret = await startLiveSite(pool, { BETTER_AUTH_SECRET: harness.config.secret });
    const otherKey = randomBytes(32).toString("hex");
    const otherSecret = await startLiveSite(pool, { BETTER_AUTH_SECRET: otherKey });
    t.after(() => Promise.all([sameSecret.close(), otherSecret.close()]));
    // A member on each secret; the check signs in the owner alone.
    await harness.registerMember("first.member@example.com", "a member's long passphrase");
    await registerWith(t, otherKey, "second.member@example.com");
    const members = await memberRows();
    assert.equal(members?.length, 2);
    // Only what the script needs, so nothing from this shell reaches it.
    const env = {
      BETTER_AUTH_URL: sameSecret.baseUrl,
      BETTER_AUTH_SECRET: harness.config.secret,
      DATABASE_URL_UNPOOLED: databaseUrl,
      AUTH_OWNER_EMAIL: OWNER_EMAIL,
    };
    const checked = await runScript("check-owner", env, [NEW_PASSWORD, new URL(sameSecret.baseUrl).host]);
    assert.equal(checked.code, 0, checked.output);
    assert.match(checked.output, /^Password for owner@example\.com: \n\nChecking that http:\/\/127\.0\.0\.1:\d+ signs owner@example\.com in/);
    // The typed host isn't echoed here, as no terminal is attached.
    assert.match(
      checked.output,
      /\nType 127\.0\.0\.1:\d+ to send them there: Production signed in with the password and a TOTP code, then signed out again\.\n$/,
    );

    const refused = await runScript("check-owner", { ...env, BETTER_AUTH_URL: otherSecret.baseUrl }, [
      NEW_PASSWORD,
      new URL(otherSecret.baseUrl).host,
    ]);
    assert.equal(refused.code, 1, refused.output);
    assert.match(refused.output, /\nThe check failed\. Production couldn't check the code\./);
    assert.deepEqual([lines(errors, UNREADABLE_TOTP_SECRET), lines(errors, UNREADABLE_MEMBER_TOTP_SECRET)], [1, 0]);

    const unread = await runScript("check-owner", { ...env, BETTER_AUTH_SECRET: randomBytes(32).toString("hex") }, []);
    assert.equal(unread.code, 1, unread.output);
    assert.match(
      unread.output,
      /Error: This BETTER_AUTH_SECRET can't read the TOTP secret, so it isn't the secret used at setup\. It came from this shell: run unset BETTER_AUTH_SECRET, then run this again and paste that one/,
    );
    assert.doesNotMatch(unread.output, /Password for/);
    assert.deepEqual(await memberRows(), members);
  });

  test("npm run owner:create and owner:reset exit 1 after the backup codes when production can't use the setup", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const otherKey = randomBytes(32).toString("hex");
    const otherSecret = await startLiveSite(pool, { BETTER_AUTH_SECRET: otherKey });
    t.after(() => otherSecret.close());
    const env = {
      BETTER_AUTH_URL: otherSecret.baseUrl,
      BETTER_AUTH_SECRET: harness.config.secret,
      DATABASE_URL_UNPOOLED: databaseUrl,
      AUTH_OWNER_EMAIL: OWNER_EMAIL,
    };
    const code = (output: string) => totpCode(output.match(/URI: (\S+)/)?.[1] ?? "");
    const host = new URL(otherSecret.baseUrl).host;
    const failed =
      /\n {2}\w{5}-\w{5}\n\nChecking that [^\n]*\nType [^\n]*: \nThe check failed\. Production couldn't check the code\. Most likely its BETTER_AUTH_SECRET isn't this terminal's,[^\n]*\nSetup itself finished, so keep the backup codes above and the new authenticator entry\.\n$/;

    // The scripts send no client IP, so Better Auth puts their sign-ins in one shared bucket: 3 per 10 s.
    const freshLimits = () => pool?.query('delete from "rateLimit"');
    // Emptied heaps keep rows in the order they're written: a member production reads, one it can't, then the owner.
    // So a read of any one row would find a member's.
    await pool?.query('truncate "user" cascade');
    await registerWith(t, otherKey, "readable.member@example.com");
    await harness.registerMember("unreadable.member@example.com", "a member's long passphrase");
    const members = await memberRows();
    await freshLimits();
    const created = await runScript("create-owner", env, ["a third long passphrase", "a third long passphrase", code, host]);
    assert.equal(created.code, 1, created.output);
    assert.match(created.output, /^Password for owner@example\.com: \nRepeat the password: \nAccount created\./);
    assert.match(created.output, failed);

    const fourth = "a fourth long passphrase";
    await freshLimits();
    const reset = await runScript("reset-owner", env, ["no", OWNER_EMAIL, fourth, fourth, code, host]);
    assert.equal(reset.code, 1, reset.output);
    assert.match(reset.output, /\nDeleting the account\. If this stops before it prints the backup codes, run npm run owner:create to finish\./);
    assert.match(reset.output, failed);
    // Piped, no keeps the run as it was: the shell's secret, the same questions, and nothing about a new secret.
    assert.deepEqual(reset.asked, [
      NEW_SECRET_QUESTION,
      `Type ${OWNER_EMAIL} to delete the account and set it up again: `,
      `New password for ${OWNER_EMAIL}: `,
      "Repeat the password: ",
      "Enter the 6-digit code from the app: ",
      `Type ${host} to send them there: `,
    ]);
    assert.ok(reset.output.startsWith(`${NEW_SECRET_QUESTION}Sign-in record (save it: the reset deletes it):\n`));
    assert.doesNotMatch(reset.output, /With a new BETTER_AUTH_SECRET|nothing saves it|Type deployed|This shell still has/);
    assert.notEqual(await ownerTotpAs(harness.config.secret), undefined);
    // Each refused code step was the owner's, and the members stay as they were.
    assert.deepEqual([lines(errors, UNREADABLE_TOTP_SECRET), lines(errors, UNREADABLE_MEMBER_TOTP_SECRET)], [2, 0]);
    assert.deepEqual(await memberRows(), members);
  });

  /** The owner's stored TOTP secret as `secret` reads it: undefined if it can't. */
  const ownerTotpAs = async (secret: string) => {
    const row = await pool?.query(`select f."secret" from "twoFactor" f join "user" u on u."id" = f."userId" where u."role" = 'owner'`);
    const context = await createAuth({ ...harness.config, secret }, pool, "script").$context;
    return decryptTotpSecret(context, row?.rows[0]?.secret ?? "");
  };
  /** Every user, password, two-factor and session row, to compare before and after. */
  const everyRow = async () => {
    const tables = await Promise.all(
      ["user", "account", "twoFactor", "session"].map(async (table) => (await pool?.query(`select * from "${table}" order by "id"`))?.rows),
    );
    return JSON.stringify(tables);
  };
  const inviteRows = async () =>
    (await pool?.query(`select * from "verification" where "value" like '{"kind":"invite",%' order by "id"`))?.rows;

  test("npm run owner:reset with no keeps this shell's secret: production signs in with only the new password and TOTP, and members, their sessions and invites stay", async (t) => {
    const live = await startLiveSite(pool, { BETTER_AUTH_SECRET: harness.config.secret });
    t.after(() => live.close());
    const oldPassword = "an old long passphrase";
    await resetOwner(harness.scriptAuth, harness.config, resetPrompts(async () => oldPassword));
    const old = await harness.enrollOwner(oldPassword);
    const context = await harness.scriptAuth.$context;
    for (const member of (await memberRows()) ?? []) {
      await context.internalAdapter.createSession(member.id);
    }
    await createInvite(context, OWNER_EMAIL, "waiting.invitee@example.com");
    const { token } = await createInvite(context, OWNER_EMAIL, "started.invitee@example.com");
    assert.equal((await harness.post(REGISTER_START_PATH, { token })).status, 200);
    const members = await memberRows();
    assert.deepEqual(members?.map((member) => member.sessions), [1, 1]);
    const invites = await inviteRows();
    assert.equal(invites?.length, 2);
    const env = {
      BETTER_AUTH_URL: live.baseUrl,
      BETTER_AUTH_SECRET: harness.config.secret,
      DATABASE_URL_UNPOOLED: databaseUrl,
      AUTH_OWNER_EMAIL: OWNER_EMAIL,
    };
    const code = (output: string) => totpCode(output.match(/URI: (\S+)/)?.[1] ?? "");
    const host = new URL(live.baseUrl).host;
    const kept = "a long passphrase typed after no";

    await pool?.query('delete from "rateLimit"');
    const reset = await runScript("reset-owner", env, ["no", OWNER_EMAIL, kept, kept, code, host]);
    assert.equal(reset.code, 0, reset.output);
    // No deployed question.
    assert.deepEqual(reset.asked, [
      NEW_SECRET_QUESTION,
      `Type ${OWNER_EMAIL} to delete the account and set it up again: `,
      `New password for ${OWNER_EMAIL}: `,
      "Repeat the password: ",
      "Enter the 6-digit code from the app: ",
      `Type ${host} to send them there: `,
    ]);
    assert.ok(reset.output.endsWith(": Production signed in with the password and a TOTP code, then signed out again.\n"));
    assert.doesNotMatch(reset.output.replace(NEW_SECRET_QUESTION, ""), /new secret|new BETTER_AUTH_SECRET|This shell still has|[0-9a-f]{64}/i);
    const uri = reset.output.match(/URI: (\S+)/)?.[1] ?? "";
    assert.deepEqual(entryOf(uri), { label: `Gahyki:${OWNER_EMAIL}`, issuer: "Gahyki" });
    assert.notEqual(await ownerTotpAs(harness.config.secret), undefined);
    assert.deepEqual(await memberRows(), members);
    assert.deepEqual(await inviteRows(), invites);

    assert.equal((await harness.post("/sign-in/email", { email: OWNER_EMAIL, password: oldPassword })).status, 401);
    const oldCode = await harness.signIn({ path: "/two-factor/verify-totp", code: totpCode(old.totpURI) }, { password: kept });
    assert.equal((await oldCode.second.json()).code, "INVALID_CODE");
    const oldBackup = await harness.signIn({ path: "/two-factor/verify-backup-code", code: old.backupCodes[0] }, { password: kept });
    assert.equal(oldBackup.second.status, 401);
    const { cookies } = await harness.signIn({ path: "/two-factor/verify-totp", code: totpCode(uri) }, { password: kept });
    assert.equal((await harness.me(cookieHeader(cookies))).status, 200);
  });

  test("npm run owner:reset with yes needs no BETTER_AUTH_SECRET here, and changes and shows nothing if the owner stops before the delete", async () => {
    const before = await everyRow();
    const env = { BETTER_AUTH_URL: "http://127.0.0.1:1", DATABASE_URL_UNPOOLED: databaseUrl, AUTH_OWNER_EMAIL: OWNER_EMAIL };
    const stopped = await runScript("reset-owner", env, ["yes", "someone@example.com"]);
    assert.equal(stopped.code, 1, stopped.output);
    assert.match(stopped.output, / 2 members can't sign in with it either/);
    assert.match(stopped.output, /\nType owner@example\.com to delete the account and set it up again: .*Error: Not confirmed; nothing changed\./s);
    // No secret anywhere, the error included.
    assert.doesNotMatch(stopped.output, /nothing saves it|[0-9a-f]{64}/);
    assert.deepEqual(stopped.asked, [NEW_SECRET_QUESTION, `Type ${OWNER_EMAIL} to delete the account and set it up again: `]);

    // Piped, no with nothing exported is an error, as any missing setting is; nothing asks for a paste.
    const no = await runScript("reset-owner", env, ["no"]);
    assert.match(no.output, /Error: Missing BETTER_AUTH_SECRET\./);
    assert.deepEqual(no.asked, [NEW_SECRET_QUESTION]);
    // Any other answer asks again; yes and no take any case and spaces.
    const again = await runScript("reset-owner", env, ["new", "", "yess", " Y ", "someone@example.com"]);
    assert.deepEqual(again.asked.slice(0, 5), [...Array(4).fill(NEW_SECRET_QUESTION), `Type ${OWNER_EMAIL} to delete the account and set it up again: `]);
    assert.match(again.output, /With a new BETTER_AUTH_SECRET/);
    const shellSecret = { ...env, BETTER_AUTH_SECRET: harness.config.secret };
    const upper = await runScript("reset-owner", shellSecret, [" NO ", "someone@example.com"]);
    assert.deepEqual(upper.asked, [NEW_SECRET_QUESTION, `Type ${OWNER_EMAIL} to delete the account and set it up again: `]);
    assert.doesNotMatch(upper.output, /With a new BETTER_AUTH_SECRET/);
    // A secret that can't read the TOTP secret stops before anything is shown.
    const wrong = await runScript("reset-owner", { ...env, BETTER_AUTH_SECRET: randomBytes(32).toString("hex") }, ["n"]);
    assert.ok(wrong.output.includes(`Error: ${UNREADABLE_SECRET_STOP}\n`), wrong.output);
    assert.doesNotMatch(wrong.output, /Sign-in record/);
    // Better Auth would encrypt with BETTER_AUTH_SECRETS instead, so the new secret would do nothing.
    const secrets = await runScript("reset-owner", { ...env, BETTER_AUTH_SECRETS: `1:${randomBytes(32).toString("hex")}` }, ["yes"]);
    assert.match(secrets.output, /Error: Better Auth would use BETTER_AUTH_SECRETS from this shell, not the new secret\./);
    assert.doesNotMatch(secrets.output, /nothing saves it|Sign-in record/);
    assert.deepEqual([no.code, again.code, upper.code, wrong.code, secrets.code], [1, 1, 1, 1, 1]);
    assert.deepEqual(wrong.asked, [NEW_SECRET_QUESTION]);
    assert.equal(secrets.asked.length, 1);
    assert.equal(await everyRow(), before);
  });

  test("npm run owner:reset with yes shows the secret before the delete and at the end, sets up TOTP with it, and checks production once it is redeployed", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    // Production, still on the secret this shell has.
    const live = await startLiveSite(pool, { BETTER_AUTH_SECRET: harness.config.secret });
    t.after(() => live.close());
    const env = {
      BETTER_AUTH_URL: live.baseUrl,
      BETTER_AUTH_SECRET: harness.config.secret,
      DATABASE_URL_UNPOOLED: databaseUrl,
      AUTH_OWNER_EMAIL: OWNER_EMAIL,
    };
    const members = await memberRows();
    const code = (output: string) => totpCode(output.match(/URI: (\S+)/)?.[1] ?? "");
    const host = new URL(live.baseUrl).host;
    /** The last lines: the secret again, where it goes, and (this shell exports the old one) to unset it. */
    const closing = (secret: string) =>
      `\nThe new BETTER_AUTH_SECRET again:\n\n${secret}\n\nSave it in your password manager and as Vercel's` +
      " BETTER_AUTH_SECRET (Production), if you haven't yet; the next owner script asks for it. This shell still has" +
      " the old BETTER_AUTH_SECRET: run unset BETTER_AUTH_SECRET before the next owner script, so it asks for the new" +
      " one. Once you have stored it and the backup codes, clear this terminal's scrollback.\n";

    // Confirmed before the redeploy is live: the check says so.
    const fifth = "a fifth long passphrase";
    await pool?.query('delete from "rateLimit"');
    const early = await runScript("reset-owner", env, ["yes", OWNER_EMAIL, fifth, fifth, code, "deployed", host]);
    assert.equal(early.code, 1, early.output);
    assert.match(
      early.output,
      /\nThe check failed\. Production couldn't check the code\. Most likely it doesn't run with the new BETTER_AUTH_SECRET yet: the redeploy may not be live,[^\n]* run npm run owner:check and paste that value when it asks\.[^\n]*\nSetup itself finished, so keep the backup codes above and the new authenticator entry\.\n/,
    );
    assert.ok(early.output.endsWith(closing(shownSecret(early.output))));
    assert.equal(lines(errors, UNREADABLE_TOTP_SECRET), 1);

    const sixth = "a sixth long passphrase";
    await pool?.query('delete from "rateLimit"');
    const reset = await runScript("reset-owner", env, [
      "yes",
      OWNER_EMAIL,
      sixth,
      sixth,
      code,
      (output) => {
        live.redeploy({ BETTER_AUTH_SECRET: shownSecret(output) });
        return "deployed";
      },
      host,
    ]);
    assert.equal(reset.code, 0, reset.output);
    const secret = shownSecret(reset.output);
    // 32 random bytes in hex, like openssl rand -hex 32, shown before the delete and at the end, and never this shell's.
    assert.match(secret, /^[0-9a-f]{64}$/);
    assert.equal(reset.output.split(secret).length, 3);
    assert.notEqual(secret, shownSecret(early.output));
    assert.notEqual(secret, harness.config.secret);
    assert.deepEqual(reset.asked, [
      NEW_SECRET_QUESTION,
      `Type ${OWNER_EMAIL} to delete the account and set it up again: `,
      `New password for ${OWNER_EMAIL}: `,
      "Repeat the password: ",
      "Enter the 6-digit code from the app: ",
      "Type deployed once the deployment is Ready, or press Enter to check later: ",
      `Type ${host} to send them there: `,
    ]);
    assert.match(reset.output, /\nDatabase: [^\n]*\n\nWith a new BETTER_AUTH_SECRET[^\n]* 2 members can't sign in with it either/);
    assert.match(reset.output, /\n {2}\w{5}-\w{5}\n\nPut the new secret in Vercel's BETTER_AUTH_SECRET \(Production\) and redeploy/);
    assert.ok(reset.output.endsWith(`Production signed in with the password and a TOTP code, then signed out again.\n${closing(secret)}`));
    // The new TOTP secret is encrypted with the shown secret, not this shell's.
    assert.notEqual(await ownerTotpAs(secret), undefined);
    assert.equal(await ownerTotpAs(harness.config.secret), undefined);
    assert.deepEqual(await memberRows(), members);
  });
});
