import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { after, before, describe, test } from "node:test";
import { memoryAdapter } from "better-auth/adapters/memory";
import { parseAuthConfig } from "../server/authConfig.js";
import { type Auth, createAuth } from "../server/betterAuth.js";
import { type InviteContext, inviteIdentifier, readInvite, serializeInvite } from "../server/inviteStore.js";
import { INVITE_TTL_MS, readInviteFragment } from "../server/registrationContract.js";
import { INVITE_USAGE, parseInviteArgs, runInviteCommand, runInviteScript } from "../scripts/inviteCommand.js";
import { createOwner } from "../scripts/ownerSetup.js";
import { authEnv, emptyMemoryDb, ORIGIN, OWNER_EMAIL, OWNER_PASSWORD } from "./authHarness.js";
import { freshDatabase, skipPostgres } from "./postgresHarness.js";

const MEMBER = "member@example.com";
const DAY = 24 * 60 * 60 * 1000;
// The next midnight (UTC): Better Auth checks expiry against the real clock, so these invites must still be open by it.
const NOW = Math.ceil(Date.now() / DAY) * DAY;
const LATER = NOW + 60 * 60 * 1000;
/** How the command prints a time within a second of a midnight. */
const printed = (time: number) => `${new Date(time).toISOString().slice(0, 10)}T00:00:00Z`;

function openAuth() {
  const db = emptyMemoryDb();
  const settings = parseAuthConfig(authEnv(), [ORIGIN]);
  assert.ok("config" in settings);
  return { db, config: settings.config, auth: createAuth(settings.config, memoryAdapter(db), "script") };
}

/** Runs owner:invite with `args`; returns the exit code and each line it said. */
async function run(context: InviteContext, config: ReturnType<typeof openAuth>["config"], args: string[], now = NOW) {
  const said: string[] = [];
  const code = await runInviteCommand(args, { context, config, say: (text) => said.push(text), now });
  return { code, said };
}

/** The token in the link line of an invite's output. */
const tokenOf = (said: string[]) => readInviteFragment(new URL(said[1]?.trim() ?? "").hash) ?? "";

describe("npm run owner:invite", () => {
  let db: ReturnType<typeof openAuth>["db"];
  let config: ReturnType<typeof openAuth>["config"];
  let auth: Auth;
  let context: InviteContext;
  const stored = () => JSON.stringify(db.verification);
  before(async () => {
    ({ db, config, auth } = openAuth());
    context = await auth.$context;
    await createOwner(auth, OWNER_EMAIL, OWNER_PASSWORD);
    await (await auth.$context).internalAdapter.createUser(
      { email: "taken@example.com", name: "Member", emailVerified: false, role: "member" },
      { method: "email-password" },
    );
  });

  test("anything but <email>, list or cancel <email> prints the usage, exits 1 and writes nothing", async () => {
    const unchanged = stored();
    for (const args of [[], ["list", "extra"], ["cancel"], ["cancel", MEMBER, "extra"], [MEMBER, "extra"]]) {
      assert.deepEqual(await run(context, config, args), { code: 1, said: [INVITE_USAGE] }, args.join(" "));
    }
    assert.equal(stored(), unchanged);
  });

  test("an invite prints the link once, with when it ends and who it is for", async () => {
    const { code, said } = await run(context, config, [` ${MEMBER.toUpperCase()} `]);
    assert.equal(code, 0);
    const token = tokenOf(said);
    assert.deepEqual(said, [
      `Invite for ${MEMBER}: works until ${printed(NOW + INVITE_TTL_MS)} (7 days), once.`,
      `  ${ORIGIN}/void#invite=${token}`,
      `Send it yourself; anyone with the link can register as ${MEMBER}.`,
    ]);
    // The token shows once, inside the link, and is stored only as its hash.
    assert.equal(said.join("\n").split(token).length, 2);
    assert.ok(!stored().includes(token));
    assert.deepEqual((await readInvite(context, token, NOW))?.record, {
      kind: "invite",
      email: MEMBER,
      createdAt: NOW,
      wrongCodes: 0,
    });
  });

  test("a second invite for the email says the first one no longer works, and it doesn't", async () => {
    const { said: first } = await run(context, config, ["other@example.com"]);
    const { code, said } = await run(context, config, ["other@example.com"], NOW + 1);
    assert.equal(code, 0);
    assert.equal(said.at(-1), "The earlier invite for other@example.com no longer works.");
    assert.equal(await readInvite(context, tokenOf(first), NOW + 1), null);
    assert.ok(await readInvite(context, tokenOf(said), NOW + 1));
  });

  test("list shows each open invite, oldest first, and no token", async () => {
    const { said: started } = await run(context, config, ["started@example.com"], NOW + 2);
    await run(context, config, ["newer@example.com"], NOW + 3);
    // Then the member of the older invite started the setup and typed two wrong codes, which writes its row again.
    const identifier = inviteIdentifier(tokenOf(started));
    const { internalAdapter } = await auth.$context;
    const consumed = await internalAdapter.consumeVerificationValue(identifier);
    assert.ok(consumed);
    await internalAdapter.createVerificationValue({
      identifier,
      value: serializeInvite({
        kind: "invite",
        email: "started@example.com",
        createdAt: NOW + 2,
        wrongCodes: 2,
        setup: { secret: "encrypted", backupCodes: "encrypted" },
      }),
      expiresAt: consumed.expiresAt,
    });
    const unchanged = stored();
    const { code, said } = await run(context, config, ["list"], LATER);
    assert.equal(code, 0);
    const times = `created ${printed(NOW)}, expires ${printed(NOW + INVITE_TTL_MS)}`;
    assert.deepEqual(said, [
      `${MEMBER}: ${times}, setup started no, wrong codes 0/5`,
      `other@example.com: ${times}, setup started no, wrong codes 0/5`,
      `started@example.com: ${times}, setup started yes, wrong codes 2/5`,
      `newer@example.com: ${times}, setup started no, wrong codes 0/5`,
    ]);
    assert.doesNotMatch(said.join("\n"), /[A-Za-z0-9]{32}/);
    assert.equal(stored(), unchanged);
    assert.deepEqual(await run(context, config, ["list"], NOW + 3 + INVITE_TTL_MS), {
      code: 0,
      said: ["No open invites."],
    });
  });

  test("cancel ends the email's invite; one with none exits 1", async () => {
    const { said: invited } = await run(context, config, ["cancel.me@example.com"]);
    assert.deepEqual(await run(context, config, ["cancel", " Cancel.Me@example.com "], LATER), {
      code: 0,
      said: ["Cancelled the invite for cancel.me@example.com."],
    });
    assert.equal(await readInvite(context, tokenOf(invited), LATER), null);
    assert.deepEqual(await run(context, config, ["cancel", "cancel.me@example.com"], LATER), {
      code: 1,
      said: ["No open invite for cancel.me@example.com."],
    });
    // Other invites stay open.
    assert.equal((await run(context, config, ["list"], LATER)).said.length, 4);
  });

  test("the owner's email, a taken email and a non-email are refused, and nothing is written", async () => {
    const unchanged = stored();
    await assert.rejects(run(context, config, [OWNER_EMAIL.toUpperCase()]), /That is the owner's email/);
    await assert.rejects(run(context, config, ["taken@example.com"]), {
      message: "An account already exists for taken@example.com.",
    });
    await assert.rejects(run(context, config, ["not-an-email"]), { message: "That is not an email address." });
    assert.equal(stored(), unchanged);
  });
});

describe("npm run owner:invite's arguments", () => {
  test("are read as <email>, list or cancel <email>, and nothing else", () => {
    assert.deepEqual(parseInviteArgs([MEMBER]), { action: "invite", email: MEMBER });
    assert.deepEqual(parseInviteArgs(["list"]), { action: "list" });
    assert.deepEqual(parseInviteArgs(["cancel", " Member@Example.com "]), { action: "cancel", email: MEMBER });
    for (const args of [[], ["list", "extra"], ["cancel"], ["cancel", MEMBER, "extra"], [MEMBER, "extra"]]) {
      assert.equal(parseInviteArgs(args), null, args.join(" "));
    }
  });

  test("a wrong shape prints the usage before any setting is read", () => {
    const script = (args: string[]) =>
      spawnSync(process.execPath, ["--import", "tsx", "scripts/invite.ts", ...args], {
        cwd: new URL("..", import.meta.url),
        env: { PATH: process.env.PATH ?? "" },
        encoding: "utf8",
      });
    const usage = script([]);
    assert.deepEqual([usage.status, usage.stdout, usage.stderr], [1, `${INVITE_USAGE}\n`, ""]);
    const list = script(["list"]);
    assert.equal(list.status, 1);
    assert.match(list.stderr, /Set BETTER_AUTH_URL, BETTER_AUTH_SECRET, DATABASE_URL and AUTH_OWNER_EMAIL\./);
  });
});

describe("npm run owner:invite needs the owner account", () => {
  test("with no owner, or a member's email as AUTH_OWNER_EMAIL, it refuses before writing anything", async () => {
    const { db, config, auth } = openAuth();
    const said: string[] = [];
    const say = (text: string) => said.push(text);
    await assert.rejects(runInviteScript(auth, config, [MEMBER], say), {
      message: `No account for ${OWNER_EMAIL}. Run npm run owner:create.`,
    });
    const { internalAdapter } = await auth.$context;
    await internalAdapter.createUser(
      { email: "taken@example.com", name: "Member", emailVerified: false, role: "member" },
      { method: "email-password" },
    );
    await assert.rejects(runInviteScript(auth, { ...config, ownerEmail: "taken@example.com" }, [MEMBER], say), {
      message: "taken@example.com is a member account, not the owner's. Set AUTH_OWNER_EMAIL to the owner's email.",
    });
    assert.deepEqual([db.verification, said], [[], []]);

    await createOwner(auth, OWNER_EMAIL, OWNER_PASSWORD);
    assert.equal(await runInviteScript(auth, config, [MEMBER], say), 0);
    assert.equal(db.verification.length, 1);
    assert.match(said[0] ?? "", /^Invite for member@example\.com: works until /);
  });
});

describe("npm run owner:invite on a database that misses a migration", { skip: skipPostgres }, () => {
  let database: Awaited<ReturnType<typeof freshDatabase>> | undefined;
  after(() => database?.drop());

  test("refuses before writing anything", async () => {
    database = await freshDatabase();
    const settings = parseAuthConfig(authEnv(), [ORIGIN]);
    assert.ok("config" in settings);
    await createOwner(createAuth(settings.config, database.pool, "script"), OWNER_EMAIL, OWNER_PASSWORD);
    // A column 0003 adds, as if the code were deployed before db:migrate.
    await database.pool.query('alter table "authEvent" drop column "account"');
    const auth = createAuth(settings.config, database.pool, "script");
    const said: string[] = [];
    await assert.rejects(
      runInviteScript(auth, settings.config, [MEMBER], (text) => said.push(text)),
      /schema mismatch[\s\S]*authEvent\.account/,
    );
    assert.deepEqual(said, []);
    assert.equal((await database.pool.query('select 1 from "verification"')).rowCount, 0);
  });
});
