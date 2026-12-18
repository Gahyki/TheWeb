import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { after, beforeEach, describe, test } from "node:test";
import type { BetterAuthOptions } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { symmetricEncrypt } from "better-auth/crypto";
import { parseAuthConfig } from "../../server/authConfig.js";
import { type Auth, createAuth } from "../../server/betterAuth.js";
import { decryptTotpSecret } from "../../server/totpSecret.js";
import { vercelSource } from "../../src/hosts.js";
import {
  chooseResetSecret,
  type Connect,
  DEFAULT_SITE,
  makeSecret,
  openScriptAuth,
  PASTE_OR_KEEP_SECRET,
  PASTE_SECRET,
  type ScriptOptions,
} from "../../scripts/ownerScript.js";
import {
  beginTotpEnrollment,
  checkOwner,
  createOwner,
  createOwnerIfMissing,
  finishSetup,
  finishTotpEnrollment,
  ownerEmailOf,
  readSignInRecord,
  requireOwner,
  resetOwner,
  signOutEverywhere,
} from "../../scripts/ownerSetup.js";
import {
  authEnv,
  emptyMemoryDb,
  NEW_PASSWORD,
  ORIGIN,
  OWNER_EMAIL,
  OWNER_PASSWORD,
  ownerAnswers,
  resetPrompts,
  startLiveSite,
  totpCode,
} from "../helpers/authHarness.js";
import { freshDatabase, skipPostgres } from "../helpers/postgresHarness.js";

const MEMBERS = ["member@example.com", "another.member@example.com"];
const MEMBER_PASSWORD = "a member's long passphrase";
const notOwner = (email: string) => ({
  message: `${email} is a member account, not the owner's. Run unset AUTH_OWNER_EMAIL, so the script reads the owner's email from the database.`,
});
/** owner:create's refusal of a member's email from the shell. */
const notOwnerToCreate = (email: string) => ({
  message: `${email} is a member account, not the owner's. Run unset AUTH_OWNER_EMAIL, then run npm run owner:create again and type the owner's email.`,
});

function scriptAuth(database: BetterAuthOptions["database"]) {
  const settings = parseAuthConfig(authEnv());
  assert.ok("config" in settings);
  return { auth: createAuth(settings.config, database, "script"), config: settings.config };
}

/** A signed-in session row for `userId`. */
async function addSession(auth: Auth, userId: string) {
  const { adapter } = await auth.$context;
  await adapter.create({
    model: "session",
    data: {
      userId,
      token: randomBytes(16).toString("hex"),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      updatedAt: new Date(),
      twoFactorVerified: true,
    },
  });
}

/** Members the way registration leaves them: password, verified TOTP, and two sessions each. */
async function seedMembers(auth: Auth) {
  const context = await auth.$context;
  const ids: string[] = [];
  for (const email of MEMBERS) {
    const user = await context.internalAdapter.createUser(
      { email, name: "Member", emailVerified: false, role: "member", twoFactorEnabled: true },
      { method: "email-password" },
    );
    await context.internalAdapter.linkAccount({
      userId: user.id,
      providerId: "credential",
      accountId: user.id,
      password: await context.password.hash(MEMBER_PASSWORD),
    });
    const encrypt = (data: string) => symmetricEncrypt({ key: context.secretConfig, data });
    await context.adapter.create({
      model: "twoFactor",
      data: {
        userId: user.id,
        secret: await encrypt("member-totp-secret"),
        backupCodes: await encrypt("[]"),
        verified: true,
        failedVerificationCount: 3,
      },
    });
    await addSession(auth, user.id);
    await addSession(auth, user.id);
    ids.push(user.id);
  }
  return ids;
}

/** Every user, account, twoFactor and session row of `ids`, to compare before and after. */
async function rowsOf(auth: Auth, ids: string[]) {
  const { adapter } = await auth.$context;
  const rows: Record<string, unknown[]> = {};
  for (const model of ["user", "account", "twoFactor", "session"]) {
    rows[model] = await adapter.findMany({
      model,
      where: [{ field: model === "user" ? "id" : "userId", operator: "in", value: ids }],
      sortBy: { field: "id", direction: "asc" },
    });
  }
  return JSON.stringify(rows);
}

async function setUpOwner(auth: Auth) {
  await createOwner(auth, OWNER_EMAIL, OWNER_PASSWORD);
  const enrollment = await beginTotpEnrollment(auth, OWNER_EMAIL, OWNER_PASSWORD);
  await finishTotpEnrollment(auth, enrollment, () => totpCode(enrollment.totpURI));
  await addSession(auth, enrollment.userId);
  await addSession(auth, enrollment.userId);
  return enrollment.userId;
}

/** Prompts that fail the test if a refused run asks or says anything. */
const silent = {
  say: (text: string) => assert.fail(`said ${text}`),
  ask: async (question: string) => assert.fail(`asked ${question}`),
  askNewPassword: async (label: string) => assert.fail(`asked ${label}`),
};
/** owner:check's live check, failing the test if it sends anything. */
const sendsNothing = { fetch: async () => assert.fail("sent a request") };

const sessionsOf = async (auth: Auth, userId: string) =>
  (await auth.$context).adapter.count({ model: "session", where: [{ field: "userId", value: userId }] });

/** The owner's stored TOTP secret, as `auth`'s BETTER_AUTH_SECRET reads it: undefined if it can't. */
async function ownerTotpAs(auth: Auth) {
  const context = await auth.$context;
  const { user } = await requireOwner(auth, OWNER_EMAIL);
  const row = await context.adapter.findOne<{ secret: string }>({ model: "twoFactor", where: [{ field: "userId", value: user.id }] });
  return row ? decryptTotpSecret(context, row.secret) : undefined;
}

/**
 * Prompts for openScriptAuth that type `answers` in order, on a terminal unless `interactive` is false. `log` keeps
 * what was said and asked; a question past the last answer fails the test.
 */
function typed(answers: string[], interactive = true) {
  const log: string[] = [];
  return {
    log,
    interactive,
    say: (text: string) => {
      log.push(text);
    },
    ask: async (question: string, hidden = false) => {
      log.push(`${hidden ? "hidden" : "ask"}: ${question}`);
      const answer = answers.shift();
      return answer ?? assert.fail(`asked ${question} with no answer left`);
    },
    askNewPassword: async (label: string) => assert.fail(`asked ${label}`),
  };
}

const URL_QUESTION = `ask: BETTER_AUTH_URL (press Enter for ${DEFAULT_SITE}): `;
const DATABASE_QUESTION = "hidden: Paste the direct (unpooled) database URL (hidden): ";
const SECRET_QUESTION = `hidden: ${PASTE_SECRET}`;
const YES_NO = "ask: Make a new BETTER_AUTH_SECRET? (yes/no): ";
/** A database URL as the owner would paste it; the tests' connect never uses it. */
const PASTED_DATABASE = "postgres://neondb_owner:a-database-password@127.0.0.1:5432/neondb";

/** How many times `secret` shows in what the prompts said and asked. */
const timesShown = (log: string[], secret: string) => log.join("\n").split(secret).length - 1;

function ownerScopingTests(open: () => Promise<BetterAuthOptions["database"]>) {
  describe("with the owner and members", () => {
    let database: BetterAuthOptions["database"];
    let auth: Auth;
    let config: ReturnType<typeof scriptAuth>["config"];
    let ownerId: string;
    let memberIds: string[];
    beforeEach(async () => {
      database = await open();
      ({ auth, config } = scriptAuth(database));
      memberIds = await seedMembers(auth);
      ownerId = await setUpOwner(auth);
    });

    test("every owner script refuses a member's email, says what to fix, and changes nothing", async () => {
      const unchanged = await rowsOf(auth, [ownerId, ...memberIds]);
      const [member] = MEMBERS;
      await assert.rejects(requireOwner(auth, member), notOwner(member));
      await assert.rejects(signOutEverywhere(auth, member), notOwner(member));
      await assert.rejects(readSignInRecord(auth, member), notOwner(member));
      await assert.rejects(beginTotpEnrollment(auth, member, MEMBER_PASSWORD), notOwner(member));
      await assert.rejects(createOwnerIfMissing(auth, member, silent), notOwnerToCreate(member));
      // Typed at owner:create's prompt, there is nothing to unset.
      await assert.rejects(createOwnerIfMissing(auth, member, silent, false), {
        message: `${member} is a member account, not the owner's. Run npm run owner:create again and type the owner's email.`,
      });
      await assert.rejects(resetOwner(auth, { ...config, ownerEmail: member }, silent), notOwner(member));
      await assert.rejects(checkOwner(auth, { ...config, ownerEmail: member }, silent, sendsNothing), notOwner(member));
      assert.equal(await rowsOf(auth, [ownerId, ...memberIds]), unchanged);
    });

    test("an email with no account is told about the owner alone, not the members", async () => {
      assert.equal((await requireOwner(auth, OWNER_EMAIL)).user.id, ownerId);
      await assert.rejects(requireOwner(auth, "nobody@example.com"), {
        message: `The owner account is for ${OWNER_EMAIL}; run unset AUTH_OWNER_EMAIL, so the script reads it from the database, or change the owner's email.`,
      });
    });

    test("owner:create refuses a second owner and a member's email", async () => {
      const unchanged = await rowsOf(auth, [ownerId, ...memberIds]);
      await assert.rejects(createOwner(auth, "new.owner@example.com", NEW_PASSWORD), {
        message: `An account already exists for the owner: ${OWNER_EMAIL}.`,
      });
      await assert.rejects(createOwner(auth, MEMBERS[0], NEW_PASSWORD), /An account already exists/);
      assert.equal(await (await auth.$context).internalAdapter.countTotalUsers(), 1 + MEMBERS.length);
      assert.equal(await rowsOf(auth, [ownerId, ...memberIds]), unchanged);
    });

    test("the sign-in record holds only the owner's sessions and two-factor row", async () => {
      const record = await readSignInRecord(auth, OWNER_EMAIL);
      assert.equal(record.sessions.length, 2);
      assert.deepEqual(record.twoFactor, { failedVerificationCount: 0, lockedUntil: null });
    });

    test("owner:sign-out ends the owner's sessions and no member's", async () => {
      const members = await rowsOf(auth, memberIds);
      await signOutEverywhere(auth, OWNER_EMAIL);
      assert.equal(await sessionsOf(auth, ownerId), 0);
      assert.equal(await rowsOf(auth, memberIds), members);
      for (const id of memberIds) {
        assert.equal(await sessionsOf(auth, id), 2);
      }
    });

    test("owner:reset replaces the owner and keeps every member's rows", async () => {
      await addSession(auth, ownerId);
      const members = await rowsOf(auth, memberIds);
      const prompts = resetPrompts(async () => NEW_PASSWORD);
      assert.equal(await resetOwner(auth, config, prompts), NEW_PASSWORD);
      assert.equal(await rowsOf(auth, memberIds), members);
      // The owner's old user, password, two-factor and session rows are gone.
      assert.equal(await rowsOf(auth, [ownerId]), JSON.stringify({ user: [], account: [], twoFactor: [], session: [] }));
      const { user } = await requireOwner(auth, OWNER_EMAIL);
      assert.notEqual(user.id, ownerId);
      assert.equal((user as { role?: string }).role, "owner");
      const enrollment = await beginTotpEnrollment(auth, OWNER_EMAIL, NEW_PASSWORD);
      await finishTotpEnrollment(auth, enrollment, () => totpCode(enrollment.totpURI));
      assert.equal(await rowsOf(auth, memberIds), members);
    });

    test("owner:reset with a new secret names the members it locks out, shows the secret before the delete and at the end, and sets up TOTP with it", async (t) => {
      const members = await rowsOf(auth, memberIds);
      const secret = makeSecret();
      assert.match(secret, /^[0-9a-f]{64}$/);
      const withNew = createAuth({ ...config, secret }, database, "script");
      // Production after the redeploy, on this database.
      const site = await startLiveSite(database, { BETTER_AUTH_SECRET: secret });
      t.after(() => site.close());
      const prompts = ownerAnswers(NEW_PASSWORD);
      const newSecret = { value: secret, oldInShell: false };

      const password = await resetOwner(withNew, config, prompts, newSecret);
      assert.equal(await finishSetup(withNew, { ...config, baseURL: site.baseUrl }, password, prompts, { newSecret }), true);
      assert.equal(timesShown(prompts.log, secret), 2);
      const shown = prompts.log.findIndex((line) => line.includes(secret));
      assert.ok(prompts.log[shown]?.split("\n").includes(secret), "the secret is on a line of its own");
      // After every other question that can stop the reset.
      const questions = (lines: string[]) => lines.filter((line) => /^(ask|hidden|new): /.test(line));
      assert.deepEqual(questions(prompts.log.slice(0, shown)), [
        `ask: Type ${OWNER_EMAIL} to delete the account and set it up again: `,
        `new: New password for ${OWNER_EMAIL}`,
      ]);
      assert.deepEqual(prompts.log.slice(shown + 1, shown + 3), [
        "\nNow set the new secret as Vercel's BETTER_AUTH_SECRET (Production) and redeploy; this reset waits for that" +
          " before it checks the live site.",
        "\nDeleting the account. If this stops before it prints the backup codes, run npm run owner:create once Vercel's" +
          " redeploy with the new secret is Ready, and paste the new secret when it asks. If that fails, run npm run" +
          " owner:reset again with another new password, answer no, and paste the new secret.",
      ]);
      // On screen when the run ends, on its own line again, next to where to save it.
      const closing = prompts.log.at(-1) ?? "";
      assert.ok(closing.split("\n").includes(secret));
      assert.match(closing, /Save it in your password manager and as Vercel's BETTER_AUTH_SECRET \(Production\)/);
      assert.doesNotMatch(prompts.log.join("\n"), /This shell still has/);
      const warning = prompts.log.find((line) => line.startsWith("\nWith a new BETTER_AUTH_SECRET")) ?? "";
      assert.match(warning, / 2 members can't sign in with it either, because their TOTP secrets need the old one/);
      assert.ok(prompts.log.indexOf(warning) < shown);

      assert.notEqual(await ownerTotpAs(withNew), undefined);
      assert.equal(await ownerTotpAs(auth), undefined);
      assert.equal(await rowsOf(auth, memberIds), members);
    });

    test("owner:reset with a new secret changes nothing and shows no secret if the owner stops before the delete", async () => {
      const unchanged = await rowsOf(auth, [ownerId, ...memberIds]);
      const secret = makeSecret();
      const newSecret = { value: secret, oldInShell: true };
      const withNew = createAuth({ ...config, secret }, database, "script");
      /** The stop's own error, which never carries the secret. */
      const stopsWith = (message: RegExp) => (error: Error) => message.test(error.message) && !error.message.includes(secret);
      const stops: [ReturnType<typeof resetPrompts>, RegExp][] = [
        [resetPrompts(async () => NEW_PASSWORD, async () => "someone@example.com"), /Not confirmed; nothing changed\./],
        [resetPrompts(async () => "too short"), /must be 12/],
        [resetPrompts(async () => OWNER_PASSWORD), /current password/],
      ];
      for (const [prompts, message] of stops) {
        await assert.rejects(resetOwner(withNew, config, prompts, newSecret), stopsWith(message));
        assert.equal(await rowsOf(auth, [ownerId, ...memberIds]), unchanged);
        assert.equal(timesShown([...prompts.said, ...prompts.asked], secret), 0);
        assert.deepEqual(prompts.asked, [`Type ${OWNER_EMAIL} to delete the account and set it up again: `]);
      }
      // An auth that would encrypt with another secret is refused before anything is said.
      await assert.rejects(resetOwner(auth, config, silent, newSecret), stopsWith(/not the new secret\. Unset it; nothing changed\./));
      assert.equal(await rowsOf(auth, [ownerId, ...memberIds]), unchanged);
    });

    test("owner:reset with a new secret reads the sign-in record again after the new password, once the secret is shown", async () => {
      const secret = makeSecret();
      const prompts = resetPrompts(async () => {
        await (await auth.$context).internalAdapter.createSession(ownerId);
        return NEW_PASSWORD;
      });
      await resetOwner(createAuth({ ...config, secret }, database, "script"), config, prompts, { value: secret, oldInShell: false });
      const shown = prompts.said.findIndex((text) => text.includes(secret));
      assert.match(prompts.said[shown + 1] ?? "", /^The record changed while you typed/);
    });

    test("owner:reset with a new secret says to unset the old one only when this shell exports it", async () => {
      const secret = makeSecret();
      const withNew = createAuth({ ...config, secret }, database, "script");
      const unset =
        " This shell still has the old BETTER_AUTH_SECRET: run unset BETTER_AUTH_SECRET before the next owner script," +
        " so it asks for the new one.";
      const exported = resetPrompts(async () => NEW_PASSWORD);
      await resetOwner(withNew, config, exported, { value: secret, oldInShell: true });
      assert.ok(exported.said.at(-1)?.endsWith(`answer no, and paste the new secret.${unset}`));
      assert.equal(exported.said.filter((text) => text.includes("This shell still has")).length, 1);
    });

    test("owner:reset with a new secret names a single member as 1 member", async () => {
      await (await auth.$context).internalAdapter.deleteUser(memberIds[1] ?? "");
      const secret = makeSecret();
      const stopped = resetPrompts(async () => NEW_PASSWORD, async () => "someone@example.com");
      await assert.rejects(
        resetOwner(createAuth({ ...config, secret }, database, "script"), config, stopped, { value: secret, oldInShell: false }),
        /Not confirmed/,
      );
      assert.match(
        stopped.said.find((text) => text.startsWith("\nWith a new")) ?? "",
        / 1 member can't sign in with it either, because their TOTP secret needs the old one: remove them and invite them again /,
      );
    });

    test("owner:reset with a new secret counts premium accounts with the members", async () => {
      const { internalAdapter } = await auth.$context;
      const premium = await Promise.all(
        ["premium@example.com", "premium.two@example.com"].map((email) =>
          internalAdapter.createUser(
            { email, name: "Premium", emailVerified: false, role: "premium", twoFactorEnabled: true },
            { method: "email-password" },
          ),
        ),
      );
      const count = async (members: number) => {
        const secret = makeSecret();
        const stopped = resetPrompts(async () => NEW_PASSWORD, async () => "someone@example.com");
        await assert.rejects(
          resetOwner(createAuth({ ...config, secret }, database, "script"), config, stopped, { value: secret, oldInShell: false }),
          /Not confirmed/,
        );
        assert.equal((await internalAdapter.countTotalUsers([{ field: "role", value: "member" }])), members);
        return stopped.said.find((text) => text.startsWith("\nWith a new")) ?? "";
      };
      await internalAdapter.deleteUser(memberIds[1] ?? "");
      assert.match(
        await count(1),
        / every session ends, premium accounts' and members' too\. 1 member and 2 premium accounts can't sign in with it either, because their TOTP secrets need the old one: remove them and invite them again with the same role \(Members in docs\/owner-sign-in\.md\)\. /,
      );
      await internalAdapter.deleteUser(memberIds[0] ?? "");
      await internalAdapter.deleteUser(premium[1]?.id ?? "");
      assert.match(await count(0), / 1 premium account can't sign in with it either, because their TOTP secret needs the old one/);
      await internalAdapter.deleteUser(premium[0]?.id ?? "");
      assert.match(await count(0), / No members or premium accounts are registered, so no one else is locked out\. /);
    });

    test("an owner script given a premium account's email names it as premium", async () => {
      const email = "premium@example.com";
      await (await auth.$context).internalAdapter.createUser(
        { email, name: "Premium", emailVerified: false, role: "premium", twoFactorEnabled: true },
        { method: "email-password" },
      );
      await assert.rejects(requireOwner(auth, email), {
        message: `${email} is a premium account, not the owner's. Run unset AUTH_OWNER_EMAIL, so the script reads the owner's email from the database.`,
      });
      await assert.rejects(createOwnerIfMissing(auth, email, silent, false), {
        message: `${email} is a premium account, not the owner's. Run npm run owner:create again and type the owner's email.`,
      });
    });
  });

  describe("the settings a script asks for", () => {
    let database: BetterAuthOptions["database"];
    let auth: Auth;
    let config: ReturnType<typeof scriptAuth>["config"];
    let memberIds: string[];
    /** The URLs the script connected with, and how many times it closed the database. */
    let connected: string[];
    let ended: number;
    let connect: Connect;
    const script = (prompts: ReturnType<typeof typed>, options: Omit<ScriptOptions, "connect">) =>
      openScriptAuth(prompts, { ...options, connect });
    beforeEach(async () => {
      database = await open();
      ({ auth, config } = scriptAuth(database));
      memberIds = await seedMembers(auth);
      await setUpOwner(auth);
      connected = [];
      ended = 0;
      connect = (url) => {
        connected.push(url);
        return {
          database,
          end: async () => {
            ended += 1;
          },
        };
      };
    });

    test("on a terminal with nothing exported: BETTER_AUTH_URL (Enter takes the default), the database URL hidden, the owner from the database, then the secret hidden", async () => {
      // Spaces around a pasted copy are dropped: kept, they would make the secret another key.
      const prompts = typed(["", ` ${PASTED_DATABASE} `, ` ${config.secret} `]);
      const opened = await script(prompts, { owner: "database", env: {} });
      assert.deepEqual(prompts.log, [URL_QUESTION, DATABASE_QUESTION, `Owner: ${OWNER_EMAIL}`, SECRET_QUESTION]);
      assert.equal(opened.config.baseURL, "https://app.gahyki.com");
      // One direct URL serves as DATABASE_URL_UNPOOLED and DATABASE_URL, and one connection reads the owner and runs the script.
      assert.equal(opened.config.databaseUrl, PASTED_DATABASE);
      assert.deepEqual(connected, [PASTED_DATABASE]);
      assert.deepEqual([opened.config.ownerEmail, opened.config.secret], [OWNER_EMAIL, config.secret]);
      assert.deepEqual(opened.fromShell, { ownerEmail: false, secret: false });
      assert.notEqual(await ownerTotpAs(opened.auth), undefined);
      await opened.end();
      assert.equal(ended, 1);
      assert.doesNotMatch(prompts.log.join("\n"), /a-database-password|[0-9a-f]{64}/);
    });

    test("owner:create asks for the owner's email, checked as AUTH_OWNER_EMAIL is, and reads no owner", async () => {
      const prompts = typed([ORIGIN, PASTED_DATABASE, " New.Owner@Example.com ", config.secret]);
      const opened = await script(prompts, { owner: "ask", env: {} });
      assert.deepEqual(prompts.log, [URL_QUESTION, DATABASE_QUESTION, "ask: Owner email: ", SECRET_QUESTION]);
      assert.deepEqual([opened.config.baseURL, opened.config.ownerEmail], [ORIGIN, "new.owner@example.com"]);
      await assert.rejects(script(typed([ORIGIN, PASTED_DATABASE, "not an email"]), { owner: "ask", env: {} }), {
        message: "AUTH_OWNER_EMAIL must be an email address.",
      });
    });

    test("values exported in the shell are used without asking, DATABASE_URL_UNPOOLED ahead of DATABASE_URL", async () => {
      const env = {
        BETTER_AUTH_URL: ORIGIN,
        BETTER_AUTH_SECRET: config.secret,
        DATABASE_URL_UNPOOLED: PASTED_DATABASE,
        DATABASE_URL: "postgres://pooled@127.0.0.1:5432/neondb",
        AUTH_OWNER_EMAIL: OWNER_EMAIL,
      };
      for (const owner of ["ask", "database"] as const) {
        const prompts = typed([]);
        const opened = await script(prompts, { owner, env });
        assert.deepEqual(prompts.log, []);
        assert.deepEqual(
          [opened.config.baseURL, opened.config.secret, opened.config.databaseUrl, opened.config.ownerEmail],
          [ORIGIN, config.secret, PASTED_DATABASE, OWNER_EMAIL],
        );
        assert.deepEqual(opened.fromShell, { ownerEmail: true, secret: true });
      }
      // Each one alone, too: only the others are asked.
      const { BETTER_AUTH_URL: _url, ...noUrl } = env;
      const urlOnly = typed([ORIGIN]);
      await script(urlOnly, { owner: "database", env: noUrl });
      assert.deepEqual(urlOnly.log, [URL_QUESTION]);
      const pooledOnly = typed([config.secret]);
      const pooled = await script(pooledOnly, { owner: "database", env: { ...env, DATABASE_URL_UNPOOLED: "", BETTER_AUTH_SECRET: "" } });
      assert.deepEqual([pooledOnly.log, pooled.config.databaseUrl], [[SECRET_QUESTION], env.DATABASE_URL]);
    });

    test("on a terminal, an exported value is checked before any question, owner:reset's yes or no too", async () => {
      const wrong: [NodeJS.ProcessEnv, string][] = [
        [{ BETTER_AUTH_URL: "http://example.com" }, "BETTER_AUTH_URL must use https (http is allowed only for localhost and *.localhost)."],
        [{ DATABASE_URL_UNPOOLED: "mysql://root@db.example.com/site" }, "DATABASE_URL must be a postgres:// connection string."],
        [{ DATABASE_URL: "mysql://root@db.example.com/site" }, "DATABASE_URL must be a postgres:// connection string."],
        [{ AUTH_OWNER_EMAIL: "not an email" }, "AUTH_OWNER_EMAIL must be an email address."],
        [{ BETTER_AUTH_SECRET: "too short" }, "BETTER_AUTH_SECRET must be a random value of at least 32 characters."],
      ];
      for (const [env, message] of wrong) {
        const prompts = typed([]);
        await assert.rejects(script(prompts, { owner: "ask", env }), { message });
        assert.deepEqual(prompts.log, []);
        // owner:reset checks an exported secret only once no keeps it.
        if (!env.BETTER_AUTH_SECRET) {
          const reset = typed([]);
          const secret = async (shell: string | undefined) => (await chooseResetSecret(reset, shell)).secret;
          await assert.rejects(script(reset, { owner: "database", env, secret }), { message });
          assert.deepEqual(reset.log, []);
        }
      }
      assert.deepEqual(connected, []);
    });

    test("with AUTH_OWNER_EMAIL exported, it is used, and the owner checks stay", async () => {
      const [member] = MEMBERS;
      const prompts = typed([]);
      const opened = await script(prompts, {
        owner: "database",
        env: { BETTER_AUTH_URL: ORIGIN, BETTER_AUTH_SECRET: config.secret, DATABASE_URL: PASTED_DATABASE, AUTH_OWNER_EMAIL: member },
      });
      assert.deepEqual(prompts.log, []);
      await assert.rejects(requireOwner(opened.auth, opened.config.ownerEmail), notOwner(member));
      await assert.rejects(signOutEverywhere(opened.auth, opened.config.ownerEmail), notOwner(member));
    });

    test("off a terminal, a missing setting is an error as before, and nothing is asked or read", async () => {
      const env = { BETTER_AUTH_URL: ORIGIN, BETTER_AUTH_SECRET: config.secret, DATABASE_URL_UNPOOLED: PASTED_DATABASE, AUTH_OWNER_EMAIL: OWNER_EMAIL };
      const missing: [NodeJS.ProcessEnv, string][] = [
        [{}, "Set BETTER_AUTH_URL, BETTER_AUTH_SECRET, DATABASE_URL and AUTH_OWNER_EMAIL."],
        [{ ...env, BETTER_AUTH_URL: undefined }, "Missing BETTER_AUTH_URL."],
        [{ ...env, DATABASE_URL_UNPOOLED: undefined }, "Missing DATABASE_URL."],
        [{ ...env, AUTH_OWNER_EMAIL: undefined }, "Missing AUTH_OWNER_EMAIL."],
        [{ ...env, BETTER_AUTH_SECRET: undefined }, "Missing BETTER_AUTH_SECRET."],
      ];
      for (const [shell, message] of missing) {
        for (const owner of ["ask", "database"] as const) {
          const prompts = typed([], false);
          await assert.rejects(script(prompts, { owner, env: shell }), { message });
          assert.deepEqual(prompts.log, []);
        }
        // owner:reset's yes or no can't supply these, so it isn't asked; yes needs no secret.
        if (message !== "Missing BETTER_AUTH_SECRET.") {
          const reset = typed([], false);
          const secret = async (exported: string | undefined) => (await chooseResetSecret(reset, exported)).secret;
          await assert.rejects(script(reset, { owner: "database", env: shell, secret }), { message });
          assert.deepEqual(reset.log, []);
        }
      }
      assert.deepEqual([connected, ended], [[], 0]);
    });

    test("typed settings are checked as exported ones are, and a wrong one stops before the next question", async () => {
      const wrong: [string[], string][] = [
        [["http://example.com"], "BETTER_AUTH_URL must use https (http is allowed only for localhost and *.localhost)."],
        [["https://app.gahyki.com/sign-in"], "BETTER_AUTH_URL must be a bare origin, e.g. https://example.com."],
        [["", "mysql://root@127.0.0.1/site"], "DATABASE_URL must be a postgres:// connection string."],
        [["", "postgres://owner:pw@ep-example.neon.tech/neondb"], "DATABASE_URL must set sslmode=verify-full (or require) for a remote database."],
        [["", PASTED_DATABASE, "too short"], "BETTER_AUTH_SECRET must be a random value of at least 32 characters."],
        [["", PASTED_DATABASE, ""], "Missing BETTER_AUTH_SECRET."],
      ];
      for (const [answers, message] of wrong) {
        const count = answers.length;
        const prompts = typed(answers);
        await assert.rejects(script(prompts, { owner: "database", env: {} }), { message });
        assert.equal(prompts.log.filter((line) => /^(ask|hidden): /.test(line)).length, count);
      }
      // http is allowed for a *.localhost sign-in host, as the server allows it.
      const local = await script(typed(["http://app.localhost:4176", PASTED_DATABASE, config.secret]), { owner: "database", env: {} });
      assert.equal(local.config.baseURL, "http://app.localhost:4176");
      await local.end();
      // owner:create asks the email next, so a wrong database URL stops before that.
      const create = typed(["", "mysql://root@127.0.0.1/site"]);
      await assert.rejects(script(create, { owner: "ask", env: {} }), { message: "DATABASE_URL must be a postgres:// connection string." });
      assert.deepEqual(create.log, [URL_QUESTION, DATABASE_QUESTION]);
      // Every connection it made was closed.
      assert.equal(ended, connected.length);
    });

    test("owner:reset asks yes or no first; no asks for the secret hidden, where Enter keeps the shell's; then the settings and the owner", async () => {
      let made = false;
      const reset = (prompts: ReturnType<typeof typed>, env: NodeJS.ProcessEnv) =>
        script(prompts, {
          owner: "database",
          env,
          secret: async (shell) => {
            const choice = await chooseResetSecret(prompts, shell);
            made = choice.made;
            return choice.secret;
          },
        });

      const yes = typed(["yes", "", PASTED_DATABASE]);
      const fresh = await reset(yes, {});
      assert.deepEqual(yes.log, [YES_NO, URL_QUESTION, DATABASE_QUESTION, `Owner: ${OWNER_EMAIL}`]);
      assert.equal(made, true);
      assert.match(fresh.config.secret, /^[0-9a-f]{64}$/);
      assert.notEqual(fresh.config.secret, config.secret);
      assert.equal(fresh.fromShell.secret, false);

      const no = typed(["maybe", "", "No", ` ${config.secret} `, "", PASTED_DATABASE]);
      const pasted = await reset(no, {});
      assert.deepEqual(no.log, [YES_NO, YES_NO, YES_NO, SECRET_QUESTION, URL_QUESTION, DATABASE_QUESTION, `Owner: ${OWNER_EMAIL}`]);
      assert.deepEqual([made, pasted.config.secret], [false, config.secret]);

      const shell = { BETTER_AUTH_URL: ORIGIN, DATABASE_URL: PASTED_DATABASE, BETTER_AUTH_SECRET: config.secret };
      const enter = typed(["n", ""]);
      const entered = await reset(enter, shell);
      assert.deepEqual([entered.config.secret, entered.fromShell.secret], [config.secret, true]);
      assert.deepEqual(enter.log, [YES_NO, `hidden: ${PASTE_OR_KEEP_SECRET}`, `Owner: ${OWNER_EMAIL}`]);
      const other = makeSecret();
      const otherOne = await reset(typed([" N ", other]), shell);
      assert.deepEqual([otherOne.config.secret, otherOne.fromShell.secret], [other, false]);
      // Yes needs no secret in the shell, and ignores one that is there, even one that isn't valid.
      const ignored = await reset(typed(["Y"]), { ...shell, BETTER_AUTH_SECRET: "too short" });
      assert.match(ignored.config.secret, /^[0-9a-f]{64}$/);
      // A wrong paste, or Enter with nothing exported, stops before the other settings.
      const short = { message: "BETTER_AUTH_SECRET must be a random value of at least 32 characters." };
      for (const answer of ["too short", ""]) {
        const stopped = typed(["no", answer]);
        await assert.rejects(reset(stopped, {}), short);
        assert.deepEqual(stopped.log, [YES_NO, SECRET_QUESTION]);
      }
      await assert.rejects(reset(typed(["no", ""]), { ...shell, BETTER_AUTH_SECRET: "too short" }), short);
    });

    test("owner:reset off a terminal: no takes the shell's secret without asking for it, and a missing or wrong other setting stops before yes or no", async () => {
      const env = { BETTER_AUTH_URL: ORIGIN, DATABASE_URL_UNPOOLED: PASTED_DATABASE, AUTH_OWNER_EMAIL: OWNER_EMAIL };
      const choose = (prompts: ReturnType<typeof typed>, shell: NodeJS.ProcessEnv) =>
        script(prompts, { owner: "database", env: shell, secret: async (secret) => (await chooseResetSecret(prompts, secret)).secret });
      const none = typed(["no"], false);
      await assert.rejects(choose(none, env), { message: "Missing BETTER_AUTH_SECRET." });
      assert.deepEqual(none.log, [YES_NO]);
      // typed fails on a question past its answers, so no piped line can stand in for the shell's.
      const kept = typed(["no"], false);
      assert.equal((await choose(kept, { ...env, BETTER_AUTH_SECRET: config.secret })).config.secret, config.secret);
      assert.deepEqual(kept.log, [YES_NO]);
      const yes = typed(["yes"], false);
      assert.match((await choose(yes, env)).config.secret, /^[0-9a-f]{64}$/);
      // Yes ignores an exported secret that isn't valid; no checks it once it keeps it.
      const short = { ...env, BETTER_AUTH_SECRET: "too short" };
      assert.match((await choose(typed(["yes"], false), short)).config.secret, /^[0-9a-f]{64}$/);
      const message = "BETTER_AUTH_SECRET must be a random value of at least 32 characters.";
      await assert.rejects(choose(typed(["no"], false), short), { message });
      // A wrong exported setting stops before yes or no, as a missing one does.
      const wrong: [NodeJS.ProcessEnv, string][] = [
        [{ ...env, BETTER_AUTH_URL: "http://example.com" }, "BETTER_AUTH_URL must use https (http is allowed only for localhost and *.localhost)."],
        [{ ...env, DATABASE_URL_UNPOOLED: "mysql://root@db.example.com/site" }, "DATABASE_URL must be a postgres:// connection string."],
        [{ ...env, AUTH_OWNER_EMAIL: "not an email" }, "AUTH_OWNER_EMAIL must be an email address."],
      ];
      for (const [shell, stop] of wrong) {
        const stopped = typed([], false);
        await assert.rejects(choose(stopped, shell), { message: stop });
        assert.deepEqual(stopped.log, []);
      }
      // Off a terminal the owner's email isn't read from the database; the error names every unset setting.
      const noEmail = typed([], false);
      await assert.rejects(choose(noEmail, { ...env, AUTH_OWNER_EMAIL: undefined }), { message: "Missing BETTER_AUTH_SECRET, AUTH_OWNER_EMAIL." });
      assert.deepEqual(noEmail.log, []);
    });

    test("the owner's email from the database is the one account with the owner role", async () => {
      assert.equal(await ownerEmailOf(auth), OWNER_EMAIL);
      await (await auth.$context).internalAdapter.deleteUser((await requireOwner(auth, OWNER_EMAIL)).user.id);
      const create = { message: "No account has the owner role yet. Run npm run owner:create." };
      await assert.rejects(ownerEmailOf(auth), create);
      const prompts = typed(["", PASTED_DATABASE]);
      await assert.rejects(script(prompts, { owner: "database", env: {} }), create);
      assert.deepEqual([prompts.log, ended], [[URL_QUESTION, DATABASE_QUESTION], 1]);
      assert.equal(memberIds.length, MEMBERS.length);
    });
  });

  describe("with members and no owner", () => {
    let auth: Auth;
    let config: ReturnType<typeof scriptAuth>["config"];
    let memberIds: string[];
    beforeEach(async () => {
      ({ auth, config } = scriptAuth(await open()));
      memberIds = await seedMembers(auth);
    });

    test("the owner scripts say to run owner:create, and refuse a member's email", async () => {
      const unchanged = await rowsOf(auth, memberIds);
      const create = { message: `No account for ${OWNER_EMAIL}. Run npm run owner:create.` };
      await assert.rejects(requireOwner(auth, OWNER_EMAIL), create);
      await assert.rejects(signOutEverywhere(auth, OWNER_EMAIL), create);
      await assert.rejects(checkOwner(auth, config, silent, sendsNothing), create);
      await assert.rejects(createOwner(auth, MEMBERS[1], NEW_PASSWORD), {
        message: `An account already exists for ${MEMBERS[1]}.`,
      });
      await assert.rejects(createOwnerIfMissing(auth, MEMBERS[1], silent), notOwnerToCreate(MEMBERS[1]));
      assert.equal(await rowsOf(auth, memberIds), unchanged);
    });

    test("the owner's account, left a member by an owner script from before invites, is told how to be the owner again", async () => {
      const { internalAdapter } = await auth.$context;
      // Those scripts write no role, so 0003's default makes the account a member.
      const user = await internalAdapter.createUser(
        { email: OWNER_EMAIL, name: "Owner", emailVerified: true, role: "member" },
        { method: "email-password" },
      );
      const unchanged = await rowsOf(auth, [user.id, ...memberIds]);
      const told = {
        message: `${OWNER_EMAIL} is a member account, made by an owner script from before invites. To make it the owner again, see Set up step 4 in docs/owner-sign-in.md.`,
      };
      await assert.rejects(requireOwner(auth, OWNER_EMAIL), told);
      await assert.rejects(signOutEverywhere(auth, OWNER_EMAIL), told);
      await assert.rejects(createOwnerIfMissing(auth, OWNER_EMAIL, silent), told);
      await assert.rejects(resetOwner(auth, config, silent), told);
      await assert.rejects(checkOwner(auth, config, silent, sendsNothing), told);
      assert.equal(await rowsOf(auth, [user.id, ...memberIds]), unchanged);
    });

    test("owner:create makes the owner with the owner role, next to the members", async () => {
      const unchanged = await rowsOf(auth, memberIds);
      const owner = await createOwner(auth, OWNER_EMAIL, OWNER_PASSWORD);
      assert.equal((owner as { role?: string }).role, "owner");
      assert.equal((await requireOwner(auth, OWNER_EMAIL)).user.id, owner.id);
      assert.equal(await rowsOf(auth, memberIds), unchanged);
    });
  });
}

describe("owner scripts with members (memory)", () => {
  ownerScopingTests(async () => memoryAdapter(emptyMemoryDb()));

  // Postgres's one-owner index rules these out; the memory adapter has no such index.
  test("two owner-role accounts: a script that reads the owner from the database stops and asks nothing more", async () => {
    const db = emptyMemoryDb();
    const { auth } = scriptAuth(memoryAdapter(db));
    const ownerId = await setUpOwner(auth);
    const users = db.user as unknown as Record<string, unknown>[];
    users.push({ ...users.find((user) => user.id === ownerId), id: "second-owner", email: "second@example.com" });
    const two = { message: "More than one account has the owner role." };
    await assert.rejects(ownerEmailOf(auth), two);
    const prompts = typed(["", PASTED_DATABASE]);
    const connect = () => ({ database: memoryAdapter(db), end: async () => {} });
    await assert.rejects(openScriptAuth(prompts, { owner: "database", env: {}, connect }), two);
    assert.deepEqual(prompts.log, [URL_QUESTION, DATABASE_QUESTION]);
  });

  test("two owner-role accounts: reset refuses and names neither", async () => {
    const db = emptyMemoryDb();
    const { auth, config } = scriptAuth(memoryAdapter(db));
    const memberIds = await seedMembers(auth);
    const ownerId = await setUpOwner(auth);
    const users = db.user as unknown as Record<string, unknown>[];
    users.push({ ...users.find((user) => user.id === ownerId), id: "second-owner", email: "second@example.com" });
    const unchanged = await rowsOf(auth, [ownerId, "second-owner", ...memberIds]);
    await assert.rejects(resetOwner(auth, config, silent), {
      message: "More than one account has the owner role; nothing changed.",
    });
    await assert.rejects(requireOwner(auth, "nobody@example.com"), { message: "No account for nobody@example.com." });
    assert.equal(await rowsOf(auth, [ownerId, "second-owner", ...memberIds]), unchanged);
  });
});

describe("owner scripts with members (Postgres)", { skip: skipPostgres }, () => {
  const databases: Awaited<ReturnType<typeof freshDatabase>>[] = [];
  after(() => Promise.all(databases.map((database) => database.drop())));
  ownerScopingTests(async () => {
    const database = await freshDatabase();
    databases.push(database);
    return database.pool;
  });
});

test("a script's stop prints its message alone, Ctrl-C prints Stopped., and anything else its stack; each exits 1", () => {
  const stop = (error: string) =>
    spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `const { printStopsPlainly } = await import("./scripts/ownerScript.ts"); printStopsPlainly(); throw ${error};`,
      ],
      { cwd: new URL("../..", import.meta.url), env: { PATH: process.env.PATH ?? "" }, encoding: "utf8" },
    );
  const plain = stop('new Error("Not confirmed; nothing changed.")');
  assert.deepEqual([plain.status, plain.stdout, plain.stderr], [1, "", "Error: Not confirmed; nothing changed.\n"]);
  const ctrlC = stop('Object.assign(new Error("Aborted with Ctrl+C"), { name: "AbortError" })');
  assert.deepEqual([ctrlC.status, ctrlC.stderr], [1, "Stopped.\n"]);
  const bug = stop('new TypeError("a bug")');
  assert.equal(bug.status, 1);
  assert.match(bug.stderr, /^TypeError: a bug\n {4}at /);
});

// If sign-in moves to another host, this fails until the default moves with it.
test("Enter at the BETTER_AUTH_URL prompt gives a host that vercel.json sends the sign-in API to, as the docs say", async () => {
  type Condition = { type: string; value?: { eq?: string } };
  type Rewrite = { source: string; destination: string; has?: Condition[]; missing?: Condition[] };
  const { rewrites }: { rewrites: Rewrite[] } = JSON.parse(await readFile(new URL("../../vercel.json", import.meta.url), "utf8"));
  const isDefault = (condition: Condition) => condition.type === "host" && condition.value?.eq === new URL(DEFAULT_SITE).host;
  // Vercel applies the first rewrite whose source matches and whose has and missing conditions hold.
  const rewrite = rewrites.find(
    (rule) =>
      vercelSource(rule.source).test("/api/auth/sign-in/email") &&
      (rule.has ?? []).every(isDefault) &&
      !(rule.missing ?? []).some(isDefault),
  );
  assert.equal(rewrite?.destination, "/api");
  const docs = await readFile(new URL("../../docs/owner-sign-in.md", import.meta.url), "utf8");
  assert.ok(docs.includes(`- \`BETTER_AUTH_URL\`: press Enter for \`${DEFAULT_SITE}\`.`));
});
