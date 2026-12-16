import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { after, describe, type TestContext, test } from "node:test";
import { parseAuthConfig } from "../server/authConfig.js";
import { createAuth } from "../server/betterAuth.js";
import { decryptTotpSecret } from "../server/totpSecret.js";
import { DEFAULT_SITE, PASTE_OR_KEEP_SECRET, PASTE_SECRET } from "../scripts/ownerScript.js";
import { UNREADABLE_SECRET_STOP } from "../scripts/ownerSetup.js";
import { authEnv, OWNER_EMAIL, OWNER_PASSWORD, ORIGIN, startAuthApi, startLiveSite, totpCode } from "./authHarness.js";
import { freshDatabase, skipPostgres } from "./postgresHarness.js";

type Answer = string | ((shown: string) => string);

/** What a terminal shows, as plain text: no escape codes, and \n for each line end. */
const plain = (raw: string) => stripVTControlCharacters(raw).replace(/\r\n/g, "\n").replace(/\r/g, "");

/**
 * Runs `npm run <script>` the way a person does: on a terminal (tests/pty.py), with only PATH in its
 * environment unless `env` adds settings. It types each answer once a prompt shows (a function answers from
 * what is on screen) and returns the exit code, the screen and each prompt it answered. It is killed after
 * 60 s, so a prompt the test doesn't expect fails it.
 */
function onTerminal(script: string, answers: Answer[], { env = {}, args = [] }: { env?: NodeJS.ProcessEnv; args?: string[] } = {}) {
  const child = spawn("python3", ["-I", "tests/pty.py", process.execPath, "--import", "tsx", `scripts/${script}.ts`, ...args], {
    cwd: new URL("..", import.meta.url),
    env: { PATH: process.env.PATH, ...(process.env.TSX_DISABLE_CACHE ? { TSX_DISABLE_CACHE: "1" } : {}), ...env },
    timeout: 60_000,
  });
  let raw = "";
  let answeredAt = 0;
  const asked: string[] = [];
  child.stdout.on("data", (chunk) => {
    raw += chunk;
    const shown = plain(raw);
    if (shown.endsWith(": ") && shown.length > answeredAt) {
      answeredAt = shown.length;
      asked.push(shown.slice(shown.lastIndexOf("\n") + 1));
      const answer = answers.shift() ?? "";
      // Typed as keys, after the prompt is on screen, as a person would; Enter is \r.
      setTimeout(() => child.stdin.write(`${typeof answer === "function" ? answer(shown) : answer}\r`), 20);
    }
  });
  child.stderr.on("data", (chunk) => {
    raw += chunk;
  });
  return new Promise<{ code: number | null; shown: string; asked: string[] }>((resolve) => {
    child.on("close", (code) => resolve({ code, shown: plain(raw), asked }));
  });
}

const URL_PROMPT = `BETTER_AUTH_URL (press Enter for ${DEFAULT_SITE}): `;
const DATABASE_PROMPT = "Paste the direct (unpooled) database URL (hidden): ";
const YES_NO = "Make a new BETTER_AUTH_SECRET? (yes/no): ";
const code = (shown: string) => totpCode(shown.match(/URI: (\S+)/g)?.at(-1)?.slice(5) ?? "");
/** The secret owner:reset shows before the delete. */
const shownSecret = (shown: string) => shown.match(/\(nothing saves it; it shows again at the end\):\n\n([0-9a-f]{64})\n/)?.[1] ?? "";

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
    const settings = parseAuthConfig({ ...authEnv(), BETTER_AUTH_SECRET: secret }, [ORIGIN]);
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
    const migrated = await onTerminal("db-migrate", [database.url]);
    assert.equal(migrated.code, 0, migrated.shown);
    assert.equal(
      migrated.shown,
      `${DATABASE_PROMPT}\nApplied 0001_better_auth.sql.\nApplied 0002_auth_events.sql.\nApplied 0003_user_role.sql.\nDatabase is up to date.\n`,
    );
    hidesAll(migrated.shown, database.url);
    assert.equal((await database.pool.query('select count(*)::int as n from "schemaMigration"')).rows[0].n, 3);

    const piped = spawnSync(process.execPath, ["--import", "tsx", "scripts/db-migrate.ts"], {
      cwd: new URL("..", import.meta.url),
      env: {},
      encoding: "utf8",
    });
    assert.equal(piped.status, 1);
    assert.match(piped.stderr, /Error: Set DATABASE_URL_UNPOOLED \(or DATABASE_URL\)\./);
    assert.equal(piped.stdout, "");
  });

  test("npm run owner:create asks each setting, the email included, then sets up an owner production signs in", async (t) => {
    const site = await production(t, { owner: false });
    const password = "a long passphrase for create";
    const created = await onTerminal("create-owner", [site.live.baseUrl, site.url, " Owner@Example.com ", site.secret, password, password, code, site.host]);
    assert.equal(created.code, 0, created.shown);
    assert.deepEqual(created.asked, [
      URL_PROMPT,
      DATABASE_PROMPT,
      "Owner email: ",
      PASTE_SECRET,
      `Password for ${OWNER_EMAIL}: `,
      "Repeat the password: ",
      "Enter the 6-digit code from the app: ",
      `Type ${site.host} to send them there: `,
    ]);
    assert.ok(created.shown.startsWith(`${URL_PROMPT}${site.live.baseUrl}\n${DATABASE_PROMPT}\nOwner email:  Owner@Example.com \n${PASTE_SECRET}\n`));
    assert.ok(created.shown.endsWith("Production signed in with the password and a TOTP code, then signed out again.\n"));
    hidesAll(created.shown, site.url, site.secret);
    assert.ok(!created.shown.includes(password));
    assert.notEqual(await site.ownerTotpAs(site.secret), undefined);
  });

  test("npm run owner:check, owner:sign-out and owner:invite read the owner from the database and show it", async (t) => {
    const site = await production(t);
    const checked = await onTerminal("check-owner", [site.live.baseUrl, site.url, site.secret, OWNER_PASSWORD, site.host]);
    assert.equal(checked.code, 0, checked.shown);
    assert.deepEqual(checked.asked, [URL_PROMPT, DATABASE_PROMPT, PASTE_SECRET, `Password for ${OWNER_EMAIL}: `, `Type ${site.host} to send them there: `]);
    assert.ok(checked.shown.startsWith(`${URL_PROMPT}${site.live.baseUrl}\n${DATABASE_PROMPT}\nOwner: ${OWNER_EMAIL}\n${PASTE_SECRET}\n`));
    assert.ok(checked.shown.endsWith("Production signed in with the password and a TOTP code, then signed out again.\n"));
    hidesAll(checked.shown, site.url, site.secret);

    // Enter takes the default site; neither script sends anything to it.
    const { internalAdapter } = await site.auth.$context;
    await internalAdapter.createSession((await internalAdapter.findUserByEmail(OWNER_EMAIL))?.user.id ?? "");
    const signedOut = await onTerminal("sign-out-owner", ["", site.url, site.secret]);
    assert.equal(signedOut.code, 0, signedOut.shown);
    assert.equal(
      signedOut.shown,
      `${URL_PROMPT}\n${DATABASE_PROMPT}\nOwner: ${OWNER_EMAIL}\n${PASTE_SECRET}\nSigned ${OWNER_EMAIL} out of every session.\n`,
    );
    assert.equal((await site.database.pool.query('select count(*)::int as n from "session"')).rows[0].n, 0);

    const invited = await onTerminal("invite", ["", site.url, site.secret], { args: ["member@example.com"] });
    assert.equal(invited.code, 0, invited.shown);
    assert.ok(invited.shown.startsWith(`${URL_PROMPT}\n${DATABASE_PROMPT}\nOwner: ${OWNER_EMAIL}\n${PASTE_SECRET}\nInvite for member@example.com:`));
    assert.match(invited.shown, /\nInvite for member@example\.com: works until [^\n]*\n {2}https:\/\/www\.gahyki\.com\/void#invite=\w{32}\n/);
    hidesAll(invited.shown, site.url, site.secret);
  });

  test("values exported in the shell are used without asking", async (t) => {
    const site = await production(t);
    const env = { BETTER_AUTH_URL: site.live.baseUrl, BETTER_AUTH_SECRET: site.secret, DATABASE_URL_UNPOOLED: site.url, AUTH_OWNER_EMAIL: OWNER_EMAIL };
    const checked = await onTerminal("check-owner", [OWNER_PASSWORD, site.host], { env });
    assert.equal(checked.code, 0, checked.shown);
    assert.deepEqual(checked.asked, [`Password for ${OWNER_EMAIL}: `, `Type ${site.host} to send them there: `]);
    assert.doesNotMatch(checked.shown, /Owner: /);
    const signedOut = await onTerminal("sign-out-owner", [], { env });
    assert.equal(signedOut.shown, `Signed ${OWNER_EMAIL} out of every session.\n`);
  });

  test("npm run owner:reset, no: asks for the secret hidden, keeps it, and stops with nothing changed for one that can't read the TOTP secret", async (t) => {
    const site = await production(t);
    const unchanged = await site.everyRow();
    const wrong = randomBytes(32).toString("hex");
    const stopped = await onTerminal("reset-owner", [site.live.baseUrl, site.url, "no", wrong]);
    assert.equal(stopped.code, 1, stopped.shown);
    assert.deepEqual(stopped.asked, [URL_PROMPT, DATABASE_PROMPT, YES_NO, PASTE_SECRET]);
    assert.ok(stopped.shown.includes(`\nError: ${UNREADABLE_SECRET_STOP}\n`), stopped.shown);
    assert.doesNotMatch(stopped.shown, /Sign-in record/);
    hidesAll(stopped.shown, site.url, wrong);
    assert.equal(await site.everyRow(), unchanged);

    const password = "a long passphrase after no";
    const reset = await onTerminal("reset-owner", [site.live.baseUrl, site.url, "maybe", "No", site.secret, OWNER_EMAIL, password, password, code, site.host]);
    assert.equal(reset.code, 0, reset.shown);
    assert.deepEqual(reset.asked, [
      URL_PROMPT,
      DATABASE_PROMPT,
      YES_NO,
      YES_NO,
      PASTE_SECRET,
      `Type ${OWNER_EMAIL} to delete the account and set it up again: `,
      `New password for ${OWNER_EMAIL}: `,
      "Repeat the password: ",
      "Enter the 6-digit code from the app: ",
      `Type ${site.host} to send them there: `,
    ]);
    assert.ok(reset.shown.startsWith(`${URL_PROMPT}${site.live.baseUrl}\n${DATABASE_PROMPT}\nOwner: ${OWNER_EMAIL}\n${YES_NO}maybe\n${YES_NO}No\n${PASTE_SECRET}\nSign-in record`));
    assert.ok(reset.shown.endsWith("Production signed in with the password and a TOTP code, then signed out again.\n"));
    assert.doesNotMatch(reset.shown, /new secret|With a new|This shell still has|deployed/i);
    hidesAll(reset.shown, site.url, site.secret);
    assert.notEqual(await site.ownerTotpAs(site.secret), undefined);

    // With the secret exported, Enter at the paste keeps it.
    const kept = "a long passphrase after Enter";
    const enter = await onTerminal("reset-owner", [site.url, "n", "", OWNER_EMAIL, kept, kept, code, site.host], {
      env: { BETTER_AUTH_URL: site.live.baseUrl, BETTER_AUTH_SECRET: site.secret },
    });
    assert.equal(enter.code, 0, enter.shown);
    assert.deepEqual(enter.asked.slice(0, 3), [DATABASE_PROMPT, YES_NO, PASTE_OR_KEEP_SECRET]);
    assert.notEqual(await site.ownerTotpAs(site.secret), undefined);
  });

  test("npm run owner:reset, yes: the new secret shows before the delete and again as the last lines", async (t) => {
    const site = await production(t);
    const password = "a long passphrase after yes";
    const reset = await onTerminal("reset-owner", [
      site.live.baseUrl,
      site.url,
      "YES",
      OWNER_EMAIL,
      password,
      password,
      code,
      (shown) => {
        site.live.redeploy({ BETTER_AUTH_SECRET: shownSecret(shown) });
        return "deployed";
      },
      site.host,
    ]);
    assert.equal(reset.code, 0, reset.shown);
    assert.deepEqual(reset.asked, [
      URL_PROMPT,
      DATABASE_PROMPT,
      YES_NO,
      `Type ${OWNER_EMAIL} to delete the account and set it up again: `,
      `New password for ${OWNER_EMAIL}: `,
      "Repeat the password: ",
      "Enter the 6-digit code from the app: ",
      "Type deployed once the deployment is Ready, or press Enter to check later: ",
      `Type ${site.host} to send them there: `,
    ]);
    const secret = shownSecret(reset.shown);
    assert.match(secret, /^[0-9a-f]{64}$/);
    assert.equal(reset.shown.split(secret).length - 1, 2);
    assert.ok(
      reset.shown.endsWith(
        "Production signed in with the password and a TOTP code, then signed out again.\n\nThe new BETTER_AUTH_SECRET again:" +
          `\n\n${secret}\n\nSave it in your password manager and as Vercel's BETTER_AUTH_SECRET (Production), if you haven't` +
          " yet; the next owner script asks for it. Once you have stored it and the backup codes, clear this terminal's scrollback.\n",
      ),
    );
    // Nothing old was exported, so no word about one.
    assert.doesNotMatch(reset.shown, /This shell still has|read -rs/);
    hidesAll(reset.shown, site.url, site.secret);
    assert.notEqual(await site.ownerTotpAs(secret), undefined);
    assert.equal(await site.ownerTotpAs(site.secret), undefined);

    // With the old secret exported, the reset says to unset it before the delete and at the end.
    const again = "another long passphrase after yes";
    const old = await onTerminal(
      "reset-owner",
      [
        site.url,
        "y",
        OWNER_EMAIL,
        again,
        again,
        code,
        (shown) => {
          site.live.redeploy({ BETTER_AUTH_SECRET: shownSecret(shown) });
          return "deployed";
        },
        site.host,
      ],
      { env: { BETTER_AUTH_URL: site.live.baseUrl, BETTER_AUTH_SECRET: secret } },
    );
    assert.equal(old.code, 0, old.shown);
    assert.deepEqual(old.asked.slice(0, 2), [DATABASE_PROMPT, YES_NO]);
    const unset = "This shell still has the old BETTER_AUTH_SECRET: run unset BETTER_AUTH_SECRET before the next owner script, so it asks for the new one.";
    assert.equal(old.shown.split(unset).length - 1, 2);
    assert.ok(old.shown.endsWith(`${unset} Once you have stored it and the backup codes, clear this terminal's scrollback.\n`));
    hidesAll(old.shown, site.url, secret);
  });
});
