import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, beforeEach, describe, test } from "node:test";
import type { BetterAuthOptions } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { symmetricEncrypt } from "better-auth/crypto";
import { parseAuthConfig } from "../server/authConfig.js";
import { type Auth, createAuth } from "../server/betterAuth.js";
import { decryptTotpSecret } from "../server/totpSecret.js";
import { makeSecret } from "../scripts/ownerScript.js";
import {
  beginTotpEnrollment,
  checkOwner,
  createOwner,
  createOwnerIfMissing,
  finishSetup,
  finishTotpEnrollment,
  readSignInRecord,
  requireOwner,
  resetOwner,
  signOutEverywhere,
} from "../scripts/ownerSetup.js";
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
} from "./authHarness.js";
import { freshDatabase, skipPostgres } from "./postgresHarness.js";

const MEMBERS = ["member@example.com", "another.member@example.com"];
const MEMBER_PASSWORD = "a member's long passphrase";
const notOwner = (email: string) => ({
  message: `${email} is a member account, not the owner's. Set AUTH_OWNER_EMAIL to the owner's email.`,
});

function scriptAuth(database: BetterAuthOptions["database"]) {
  const settings = parseAuthConfig(authEnv(), [ORIGIN]);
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
      await assert.rejects(createOwnerIfMissing(auth, member, silent), notOwner(member));
      await assert.rejects(resetOwner(auth, { ...config, ownerEmail: member }, silent), notOwner(member));
      await assert.rejects(checkOwner(auth, { ...config, ownerEmail: member }, silent, sendsNothing), notOwner(member));
      assert.equal(await rowsOf(auth, [ownerId, ...memberIds]), unchanged);
    });

    test("an email with no account is told about the owner alone, not the members", async () => {
      assert.equal((await requireOwner(auth, OWNER_EMAIL)).user.id, ownerId);
      await assert.rejects(requireOwner(auth, "nobody@example.com"), {
        message: `The owner account is for ${OWNER_EMAIL}; set AUTH_OWNER_EMAIL to it, or change the owner's email.`,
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

    test("owner:reset with a new secret names the members it locks out, shows the secret once, and sets up TOTP with it", async (t) => {
      const members = await rowsOf(auth, memberIds);
      const secret = makeSecret();
      assert.match(secret, /^[0-9a-f]{64}$/);
      const withNew = createAuth({ ...config, secret }, database, "script");
      // Production after the redeploy, on this database.
      const site = await startLiveSite(database, { BETTER_AUTH_SECRET: secret });
      t.after(() => site.close());
      const prompts = ownerAnswers(NEW_PASSWORD);

      const password = await resetOwner(withNew, config, prompts, secret);
      assert.equal(await finishSetup(withNew, { ...config, baseURL: site.baseUrl }, password, prompts, { madeNewSecret: true }), true);
      assert.equal(timesShown(prompts.log, secret), 1);
      const shown = prompts.log.findIndex((line) => line.includes(secret));
      assert.ok(prompts.log[shown]?.split("\n").includes(secret), "the secret is on a line of its own");
      // After every other question that can stop the reset, and the delete waits until it is saved; no rotated question.
      assert.deepEqual(
        prompts.log.slice(0, shown).filter((line) => /^(ask|hidden|new): /.test(line)),
        [`ask: Type ${OWNER_EMAIL} to delete the account and set it up again: `, `new: New password for ${OWNER_EMAIL}`],
      );
      assert.deepEqual(prompts.log.slice(shown + 1, shown + 4), [
        "ask: Type saved once it is in your password manager: ",
        "\nNow set the new secret as Vercel's BETTER_AUTH_SECRET (Production) and redeploy; this reset waits for that" +
          " before it checks the live site.",
        "\nDeleting the account. If this stops before it prints the backup codes, load the new secret in this shell with" +
          " read -rs BETTER_AUTH_SECRET && export BETTER_AUTH_SECRET (paste it, then press Enter), and once Vercel's" +
          " redeploy with it is Ready, run npm run owner:create to finish. If that fails, run npm run owner:reset again" +
          " with another new password, and press Enter to keep that secret.",
      ]);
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
      const withNew = createAuth({ ...config, secret }, database, "script");
      /** The stop's own error, which never carries the secret. */
      const stopsWith = (message: RegExp) => (error: Error) => message.test(error.message) && !error.message.includes(secret);
      const stops: [ReturnType<typeof resetPrompts>, RegExp][] = [
        [resetPrompts(async () => NEW_PASSWORD, async () => "someone@example.com"), /Not confirmed; nothing changed\./],
        [resetPrompts(async () => "too short"), /must be 12/],
        [resetPrompts(async () => OWNER_PASSWORD), /current password/],
      ];
      for (const [prompts, message] of stops) {
        await assert.rejects(resetOwner(withNew, config, prompts, secret), stopsWith(message));
        assert.equal(await rowsOf(auth, [ownerId, ...memberIds]), unchanged);
        assert.equal(timesShown([...prompts.said, ...prompts.asked], secret), 0);
        assert.deepEqual(prompts.asked, [`Type ${OWNER_EMAIL} to delete the account and set it up again: `]);
      }
      // Shown, but not saved: nothing changes either.
      const notSaved = resetPrompts(async () => NEW_PASSWORD, async (question) => (question.startsWith("Type saved") ? "no" : OWNER_EMAIL));
      await assert.rejects(
        resetOwner(withNew, config, notSaved, secret),
        stopsWith(/^Not confirmed; nothing changed, and the secret above is never used\.$/),
      );
      assert.equal(await rowsOf(auth, [ownerId, ...memberIds]), unchanged);
      assert.equal(timesShown([...notSaved.said, ...notSaved.asked], secret), 1);
      assert.equal(notSaved.asked.at(-1), "Type saved once it is in your password manager: ");
      // An auth that would encrypt with another secret is refused before anything is said.
      await assert.rejects(resetOwner(auth, config, silent, secret), stopsWith(/not the new secret\. Unset it; nothing changed\./));
      assert.equal(await rowsOf(auth, [ownerId, ...memberIds]), unchanged);
    });

    test("owner:reset with a new secret reads the sign-in record again after the owner types saved", async () => {
      const secret = makeSecret();
      const prompts = resetPrompts(
        async () => NEW_PASSWORD,
        async (question) => {
          if (!question.startsWith("Type saved")) {
            return OWNER_EMAIL;
          }
          await (await auth.$context).internalAdapter.createSession(ownerId);
          return "saved";
        },
      );
      await resetOwner(createAuth({ ...config, secret }, database, "script"), config, prompts, secret);
      const shown = prompts.said.findIndex((text) => text.includes(secret));
      assert.match(prompts.said[shown + 1] ?? "", /^The record changed while you typed/);
    });

    test("owner:reset with a new secret names a single member as 1 member", async () => {
      await (await auth.$context).internalAdapter.deleteUser(memberIds[1] ?? "");
      const secret = makeSecret();
      const stopped = resetPrompts(async () => NEW_PASSWORD, async () => "someone@example.com");
      await assert.rejects(resetOwner(createAuth({ ...config, secret }, database, "script"), config, stopped, secret), /Not confirmed/);
      assert.match(
        stopped.said.find((text) => text.startsWith("\nWith a new")) ?? "",
        / 1 member can't sign in with it either, because their TOTP secret needs the old one: remove them and invite them again /,
      );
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
      await assert.rejects(createOwnerIfMissing(auth, MEMBERS[1], silent), notOwner(MEMBERS[1]));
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

  // Postgres's one-owner index rules this out; the memory adapter has no such index.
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
