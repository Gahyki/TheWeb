import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { after, describe, type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseAuthConfig } from "../../server/authConfig.js";
import { createAuth } from "../../server/betterAuth.js";
import { decryptTotpSecret } from "../../server/totpSecret.js";
import { DEFAULT_SITE, PASTE_SECRET } from "../../scripts/ownerScript.js";
import { UNREADABLE_SECRET_STOP } from "../../scripts/ownerSetup.js";
import { authEnv, OWNER_EMAIL, OWNER_PASSWORD, startAuthApi, startLiveSite, totpCode } from "../helpers/authHarness.js";
import { freshDatabase, skipPostgres } from "../helpers/postgresHarness.js";

/** A prompt, and what to type once the screen ends with it (a function answers from what is on screen). */
type Step = [prompt: string, answer: string | ((shown: string) => string)];
type Run = { code: number | null; shown: string; stderr: string };

/** What a terminal shows, as plain text: no escape codes, and \n for each line end. */
const plain = (raw: string) => stripVTControlCharacters(raw).replace(/\r\n/g, "\n").replace(/\r/g, "");

/**
 * Runs scripts/<script>.ts with tsx on a terminal (tests/scripts/pty.py), as npm run does, with only PATH in its
 * environment unless `env` adds settings; `through` runs it in sh with that pipe or redirect. It types each
 * step's answer once the screen ends with that step's prompt, and returns the exit code and the screen. It
 * fails if the script ends before it asked every prompt; a prompt that isn't the next step's waits until the
 * kill at 60 s.
 */
function onTerminal(script: string, steps: Step[], { env = {}, args = [], through = "" }: { env?: NodeJS.ProcessEnv; args?: string[]; through?: string } = {}) {
  const node = [process.execPath, "--import", "tsx", `scripts/${script}.ts`, ...args];
  const command = through ? ["sh", "-c", `"$@" ${through}`, "sh", ...node] : node;
  const settings = { PATH: process.env.PATH, ...(process.env.TSX_DISABLE_CACHE ? { TSX_DISABLE_CACHE: "1" } : {}), ...env };
  const child = spawn("python3", ["-I", fileURLToPath(new URL("pty.py", import.meta.url)), ...command], {
    cwd: new URL("../..", import.meta.url),
    // python3 may be a shim that needs this environment; the script gets only PTY_ENV.
    env: { ...process.env, PTY_ENV: JSON.stringify(settings) },
    timeout: 60_000,
  });
  let raw = "";
  let answeredAt = 0;
  child.stdout.on("data", (chunk) => {
    raw += chunk;
    const shown = plain(raw);
    const [step] = steps;
    if (step && shown.endsWith(step[0]) && shown.length > answeredAt) {
      answeredAt = shown.length;
      steps.shift();
      const answer = step[1];
      // Typed as keys, after the prompt is on screen, as a person would; Enter is \r.
      setTimeout(() => child.stdin.write(`${typeof answer === "function" ? answer(shown) : answer}\r`), 20);
    }
  });
  // pty.py's own; the script's stderr shows on the terminal.
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  return new Promise<Run>((resolve, reject) => {
    child.on("close", (code) => {
      const shown = plain(raw);
      if (steps.length > 0) {
        reject(new Error(`It never asked ${JSON.stringify(steps[0]?.[0])}. Screen:\n${shown}${stderr}`));
      }
      resolve({ code, shown, stderr });
    });
  });
}

/** Fails with the screen unless `run` exited with `code`. */
const exited = (run: Run, code: number) => assert.equal(run.code, code, `${run.shown}${run.stderr}`);

const URL_PROMPT = `BETTER_AUTH_URL (press Enter for ${DEFAULT_SITE}): `;
const DATABASE_PROMPT = "Paste the direct (unpooled) database URL (hidden): ";
const YES_NO = "Make a new BETTER_AUTH_SECRET? (yes/no): ";
const SIGNED_IN = "Production signed in with the password and a TOTP code, then signed out again.\n";
const code = (shown: string) => totpCode(shown.match(/URI: (\S+)/g)?.at(-1)?.slice(5) ?? "");
/** The secret owner:reset shows before the delete. */
const shownSecret = (shown: string) => shown.match(/\(nothing saves it; it shows again at the end\):\n\n([0-9a-f]{64})\n/)?.[1] ?? "";
/** owner:reset's questions from the confirm to the first code. */
const resetSteps = (password: string): Step[] => [
  [`Type ${OWNER_EMAIL} to delete the account and set it up again: `, OWNER_EMAIL],
  [`New password for ${OWNER_EMAIL}: `, password],
  ["Repeat the password: ", password],
  ["Enter the 6-digit code from the app: ", code],
];
const sendTo = (host: string): Step => [`Type ${host} to send them there: `, host];

// Needs Postgres: the scripts connect with the URL typed at their prompt.
describe("the owner scripts on a terminal, with nothing exported", { skip: skipPostgres }, () => {
  const databases: Awaited<ReturnType<typeof freshDatabase>>[] = [];
  after(() => Promise.all(databases.map((database) => database.drop())));

  /** A migrated database with production (on `secret`) serving it, and the owner with TOTP unless `owner` is false. */
  const production = async (t: TestContext, { owner = true } = {}) => {
    const database = await freshDatabase();
    databases.push(database);
    const secret = randomBytes(32).toString("hex");
    const live = await startLiveSite(database.pool, { BETTER_AUTH_SECRET: secret });
    t.after(() => live.close());
    const settings = parseAuthConfig({ ...authEnv(), BETTER_AUTH_SECRET: secret });
    assert.ok("config" in settings);
    const auth = createAuth(settings.config, database.pool, "script");
    if (owner) {
      const api = await startAuthApi(database.pool, { ...authEnv(), BETTER_AUTH_SECRET: secret });
      t.after(() => api.api.close());
      await api.setUpOwner();
    }
    const ownerTotpAs = async (key: string) => {
      const row = await database.pool.query(`select f."secret" from "twoFactor" f join "user" u on u."id" = f."userId" where u."role" = 'owner'`);
      return decryptTotpSecret(await createAuth({ ...settings.config, secret: key }, database.pool, "script").$context, row.rows[0]?.secret ?? "");
    };
    const everyRow = async () =>
      JSON.stringify(
        await Promise.all(["user", "account", "twoFactor", "session"].map(async (table) => (await database.pool.query(`select * from "${table}" order by "id"`)).rows)),
      );
    return { database, url: database.url, live, host: new URL(live.baseUrl).host, secret, auth, ownerTotpAs, everyRow };
  };

  /** Nothing hidden reached the screen: not the database URL or its password, nor `secret`. */
  const hidesAll = (shown: string, url: string, secret?: string) => {
    for (const kept of [url, new URL(url).password, ...(secret ? [secret] : [])]) {
      assert.ok(!shown.includes(kept), "a hidden answer showed on screen");
    }
  };

  test("npm run db:migrate asks for the database URL, hidden, and migrates; piped, it says to set it", async () => {
    const database = await freshDatabase(0);
    databases.push(database);
    const migrated = await onTerminal("db-migrate", [[DATABASE_PROMPT, database.url]]);
    exited(migrated, 0);
    assert.equal(
      migrated.shown,
      `${DATABASE_PROMPT}\nApplied 0001_better_auth.sql.\nApplied 0002_auth_events.sql.\nApplied 0003_user_role.sql.\n` +
        "Applied 0004_premium_role.sql.\nDatabase is up to date.\n",
    );
    hidesAll(migrated.shown, database.url);
    assert.equal((await database.pool.query('select count(*)::int as n from "schemaMigration"')).rows[0].n, 4);

    const piped = spawnSync(process.execPath, ["--import", "tsx", "scripts/db-migrate.ts"], {
      cwd: new URL("../..", import.meta.url),
      env: {},
      encoding: "utf8",
    });
    assert.equal(piped.status, 1);
    assert.equal(piped.stderr, "Error: Set DATABASE_URL_UNPOOLED (or DATABASE_URL).\n");
    assert.equal(piped.stdout, "");
  });

  test("npm run owner:create asks each setting, the email included, then sets up an owner production signs in", async (t) => {
    const site = await production(t, { owner: false });
    const password = "a long passphrase for create";
    const created = await onTerminal("create-owner", [
      [URL_PROMPT, site.live.baseUrl],
      [DATABASE_PROMPT, site.url],
      ["Owner email: ", " Owner@Example.com "],
      [PASTE_SECRET, site.secret],
      [`Password for ${OWNER_EMAIL}: `, password],
      ["Repeat the password: ", password],
      ["Enter the 6-digit code from the app: ", code],
      sendTo(site.host),
    ]);
    exited(created, 0);
    assert.ok(created.shown.startsWith(`${URL_PROMPT}${site.live.baseUrl}\n${DATABASE_PROMPT}\nOwner email:  Owner@Example.com \n${PASTE_SECRET}\n`));
    assert.ok(created.shown.endsWith(SIGNED_IN));
    hidesAll(created.shown, site.url, site.secret);
    assert.ok(!created.shown.includes(password));
    assert.notEqual(await site.ownerTotpAs(site.secret), undefined);
  });

  test("npm run owner:create stops on a member's email typed at its prompt, and says to type the owner's", async (t) => {
    const site = await production(t, { owner: false });
    await (await site.auth.$context).internalAdapter.createUser(
      { email: "member@example.com", name: "Member", emailVerified: false, role: "member" },
      { method: "email-password" },
    );
    const unchanged = await site.everyRow();
    const stopped = await onTerminal("create-owner", [
      [URL_PROMPT, site.live.baseUrl],
      [DATABASE_PROMPT, site.url],
      ["Owner email: ", "member@example.com"],
      [PASTE_SECRET, site.secret],
    ]);
    exited(stopped, 1);
    assert.equal(
      stopped.shown,
      `${URL_PROMPT}${site.live.baseUrl}\n${DATABASE_PROMPT}\nOwner email: member@example.com\n${PASTE_SECRET}\n` +
        "Error: member@example.com is a member account, not the owner's. Run npm run owner:create again and type the owner's email.\n",
    );
    assert.equal(await site.everyRow(), unchanged);
  });

  test("npm run owner:check, owner:sign-out and owner:invite read the owner from the database and show it", async (t) => {
    const site = await production(t);
    const checked = await onTerminal("check-owner", [
      [URL_PROMPT, site.live.baseUrl],
      [DATABASE_PROMPT, site.url],
      [PASTE_SECRET, site.secret],
      [`Password for ${OWNER_EMAIL}: `, OWNER_PASSWORD],
      sendTo(site.host),
    ]);
    exited(checked, 0);
    assert.ok(checked.shown.startsWith(`${URL_PROMPT}${site.live.baseUrl}\n${DATABASE_PROMPT}\nOwner: ${OWNER_EMAIL}\n${PASTE_SECRET}\n`));
    assert.ok(checked.shown.endsWith(SIGNED_IN));
    hidesAll(checked.shown, site.url, site.secret);

    // A pasted secret that can't read the TOTP secret: the next run asks again, so paste the right one.
    const wrong = randomBytes(32).toString("hex");
    const unread = await onTerminal("check-owner", [
      [URL_PROMPT, site.live.baseUrl],
      [DATABASE_PROMPT, site.url],
      [PASTE_SECRET, wrong],
    ]);
    exited(unread, 1);
    assert.ok(
      unread.shown.endsWith(
        "\nError: This BETTER_AUTH_SECRET can't read the TOTP secret, so it isn't the secret used at setup. Run this again" +
          " and paste that one (your password manager's copy). If it's lost, follow Recovery in docs/owner-sign-in.md.\n",
      ),
      unread.shown,
    );

    // Enter takes the default site; neither script sends anything to it.
    const { internalAdapter } = await site.auth.$context;
    await internalAdapter.createSession((await internalAdapter.findUserByEmail(OWNER_EMAIL))?.user.id ?? "");
    const signedOut = await onTerminal("sign-out-owner", [
      [URL_PROMPT, ""],
      [DATABASE_PROMPT, site.url],
      [PASTE_SECRET, site.secret],
    ]);
    exited(signedOut, 0);
    assert.equal(
      signedOut.shown,
      `${URL_PROMPT}\n${DATABASE_PROMPT}\nOwner: ${OWNER_EMAIL}\n${PASTE_SECRET}\nSigned ${OWNER_EMAIL} out of every session.\n`,
    );
    assert.equal((await site.database.pool.query('select count(*)::int as n from "session"')).rows[0].n, 0);

    const invited = await onTerminal(
      "invite",
      [
        [URL_PROMPT, ""],
        [DATABASE_PROMPT, site.url],
        [PASTE_SECRET, site.secret],
      ],
      { args: ["member@example.com", "premium"] },
    );
    exited(invited, 0);
    assert.ok(
      invited.shown.startsWith(`${URL_PROMPT}\n${DATABASE_PROMPT}\nOwner: ${OWNER_EMAIL}\n${PASTE_SECRET}\nInvite for member@example.com (premium):`),
    );
    assert.match(invited.shown, /\nInvite for member@example\.com \(premium\): works until [^\n]*\n {2}https:\/\/app\.gahyki\.com\/sign-in#invite=\w{32}\n/);
    hidesAll(invited.shown, site.url, site.secret);
  });

  test("npm run owner:role reads the owner from the database, shows it, and moves a member to premium and back", async (t) => {
    const site = await production(t);
    await (await site.auth.$context).internalAdapter.createUser(
      { email: "member@example.com", name: "Member", emailVerified: false, role: "member" },
      { method: "email-password" },
    );
    const role = async (args: string[]) => {
      const run = await onTerminal("role", [[URL_PROMPT, ""], [DATABASE_PROMPT, site.url], [PASTE_SECRET, site.secret]], { args });
      hidesAll(run.shown, site.url, site.secret);
      return run;
    };
    const settings = `${URL_PROMPT}\n${DATABASE_PROMPT}\nOwner: ${OWNER_EMAIL}\n${PASTE_SECRET}\n`;
    const stored = async () => (await site.database.pool.query(`select "name", "role" from "user" where "email" = 'member@example.com'`)).rows;
    const premium = await role(["Member@Example.com", "premium"]);
    exited(premium, 0);
    assert.equal(
      premium.shown,
      `${settings}member@example.com is now a premium account; it was a member account. Their sessions stay, and their next` +
        " page uses the new role.\n",
    );
    assert.deepEqual(await stored(), [{ name: "Premium", role: "premium" }]);
    const owner = await role([OWNER_EMAIL, "member"]);
    exited(owner, 1);
    assert.equal(owner.shown, `${settings}Error: That is the owner's email; the owner's role can't change.\n`);
    exited(await role(["member@example.com", "member"]), 0);
    assert.deepEqual(await stored(), [{ name: "Member", role: "member" }]);
  });

  test("values exported in the shell are used without asking", async (t) => {
    const site = await production(t);
    const env = { BETTER_AUTH_URL: site.live.baseUrl, BETTER_AUTH_SECRET: site.secret, DATABASE_URL_UNPOOLED: site.url, AUTH_OWNER_EMAIL: OWNER_EMAIL };
    const checked = await onTerminal("check-owner", [[`Password for ${OWNER_EMAIL}: `, OWNER_PASSWORD], sendTo(site.host)], { env });
    exited(checked, 0);
    assert.ok(checked.shown.startsWith(`Password for ${OWNER_EMAIL}: \n`));
    assert.doesNotMatch(checked.shown, /Owner: /);
    const signedOut = await onTerminal("sign-out-owner", [], { env });
    assert.equal(signedOut.shown, `Signed ${OWNER_EMAIL} out of every session.\n`);
  });

  test("only stdin decides whether a script asks: with stdout piped it asks, with stdin from a file it doesn't", async () => {
    // Ctrl-C at the first prompt stops it. stderr goes through the pipe too, so the lines keep their order.
    const piped = await onTerminal("sign-out-owner", [[URL_PROMPT, "\u0003"]], { through: "2>&1 | cat" });
    assert.ok(piped.shown.startsWith(`${URL_PROMPT}\nStopped.\n`), piped.shown);
    const missing = "Error: Set BETTER_AUTH_URL, BETTER_AUTH_SECRET, DATABASE_URL and AUTH_OWNER_EMAIL.\n";
    for (const script of ["sign-out-owner", "reset-owner"]) {
      const fromFile = await onTerminal(script, [], { through: "< /dev/null" });
      exited(fromFile, 1);
      assert.equal(fromFile.shown, missing);
    }
  });

  test("npm run owner:reset, no: asks first, then for the secret hidden, keeps it, and stops with nothing changed for one that can't read the TOTP secret", async (t) => {
    const site = await production(t);
    const unchanged = await site.everyRow();
    const wrong = randomBytes(32).toString("hex");
    const stopped = await onTerminal("reset-owner", [
      [YES_NO, "no"],
      [PASTE_SECRET, wrong],
      [URL_PROMPT, site.live.baseUrl],
      [DATABASE_PROMPT, site.url],
    ]);
    exited(stopped, 1);
    assert.equal(
      stopped.shown,
      `${YES_NO}no\n${PASTE_SECRET}\n${URL_PROMPT}${site.live.baseUrl}\n${DATABASE_PROMPT}\nOwner: ${OWNER_EMAIL}\nError: ${UNREADABLE_SECRET_STOP}\n`,
    );
    hidesAll(stopped.shown, site.url, wrong);
    assert.equal(await site.everyRow(), unchanged);

    const password = "a long passphrase after no";
    const reset = await onTerminal("reset-owner", [
      [YES_NO, "maybe"],
      [YES_NO, "No"],
      [PASTE_SECRET, ` ${site.secret} `],
      [URL_PROMPT, site.live.baseUrl],
      [DATABASE_PROMPT, site.url],
      ...resetSteps(password),
      sendTo(site.host),
    ]);
    exited(reset, 0);
    assert.ok(reset.shown.startsWith(`${YES_NO}maybe\n${YES_NO}No\n${PASTE_SECRET}\n${URL_PROMPT}${site.live.baseUrl}\n${DATABASE_PROMPT}\nOwner: ${OWNER_EMAIL}\nSign-in record`));
    assert.ok(reset.shown.endsWith(SIGNED_IN));
    assert.doesNotMatch(reset.shown, /new secret|With a new|This shell still has|deployed/i);
    hidesAll(reset.shown, site.url, site.secret);
    assert.notEqual(await site.ownerTotpAs(site.secret), undefined);

    // With the secret exported, the paste says Enter keeps it, and Enter does.
    const kept = "a long passphrase after Enter";
    const enter = await onTerminal(
      "reset-owner",
      [
        [YES_NO, "n"],
        ["Paste BETTER_AUTH_SECRET, or press Enter to use the one in this shell (hidden): ", ""],
        [DATABASE_PROMPT, site.url],
        ...resetSteps(kept),
        sendTo(site.host),
      ],
      { env: { BETTER_AUTH_URL: site.live.baseUrl, BETTER_AUTH_SECRET: site.secret } },
    );
    exited(enter, 0);
    assert.ok(enter.shown.endsWith(SIGNED_IN));
    assert.notEqual(await site.ownerTotpAs(site.secret), undefined);
  });

  test("npm run owner:reset, yes: the new secret shows before the delete and again as the last lines", async (t) => {
    const site = await production(t);
    const password = "a long passphrase after yes";
    const deployed = (shown: string) => {
      site.live.redeploy({ BETTER_AUTH_SECRET: shownSecret(shown) });
      return "deployed";
    };
    const waits: Step = ["Type deployed once the deployment is Ready, or press Enter to check later: ", deployed];
    const reset = await onTerminal("reset-owner", [
      [YES_NO, "YES"],
      [URL_PROMPT, site.live.baseUrl],
      [DATABASE_PROMPT, site.url],
      ...resetSteps(password),
      waits,
      sendTo(site.host),
    ]);
    exited(reset, 0);
    assert.ok(reset.shown.startsWith(`${YES_NO}YES\n${URL_PROMPT}${site.live.baseUrl}\n${DATABASE_PROMPT}\nOwner: ${OWNER_EMAIL}\nSign-in record`));
    const secret = shownSecret(reset.shown);
    assert.match(secret, /^[0-9a-f]{64}$/);
    assert.equal(reset.shown.split(secret).length - 1, 2);
    assert.ok(
      reset.shown.endsWith(
        `${SIGNED_IN}\nThe new BETTER_AUTH_SECRET again:\n\n${secret}\n\nSave it in your password manager and as Vercel's` +
          " BETTER_AUTH_SECRET (Production), if you haven't yet; the next owner script asks for it. Once you have stored it" +
          " and the backup codes, clear this terminal's scrollback.\n",
      ),
    );
    // Nothing old was exported, so no word about one.
    assert.doesNotMatch(reset.shown, /This shell still has/);
    hidesAll(reset.shown, site.url, site.secret);
    assert.notEqual(await site.ownerTotpAs(secret), undefined);
    assert.equal(await site.ownerTotpAs(site.secret), undefined);

    // With the old secret exported, the reset says to unset it before the delete and at the end.
    const again = "another long passphrase after yes";
    const old = await onTerminal(
      "reset-owner",
      [[YES_NO, "y"], [DATABASE_PROMPT, site.url], ...resetSteps(again), waits, sendTo(site.host)],
      { env: { BETTER_AUTH_URL: site.live.baseUrl, BETTER_AUTH_SECRET: secret } },
    );
    exited(old, 0);
    const unset = "This shell still has the old BETTER_AUTH_SECRET: run unset BETTER_AUTH_SECRET before the next owner script, so it asks for the new one.";
    assert.equal(old.shown.split(unset).length - 1, 2);
    assert.ok(old.shown.endsWith(`${unset} Once you have stored it and the backup codes, clear this terminal's scrollback.\n`));
    hidesAll(old.shown, site.url, secret);
  });
});
