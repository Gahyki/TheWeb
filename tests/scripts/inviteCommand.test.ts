import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { beforeEach, describe, test } from "node:test";
import { memoryAdapter } from "better-auth/adapters/memory";
import { parseAuthConfig } from "../../server/authConfig.js";
import { type Auth, createAuth } from "../../server/betterAuth.js";
import { type InviteContext, inviteIdentifier, listInvites, readInvite, serializeInvite } from "../../server/inviteStore.js";
import { INVITE_TTL_MS, readInviteFragment } from "../../server/registrationContract.js";
import { INVITE_USAGE, parseInviteArgs, runInviteCommand, runInviteScript } from "../../scripts/inviteCommand.js";
import { createOwner } from "../../scripts/ownerSetup.js";
import { authEnv, emptyMemoryDb, ORIGIN, OWNER_EMAIL, OWNER_PASSWORD } from "../helpers/authHarness.js";

const MEMBER = "member@example.com";
const DAY = 24 * 60 * 60 * 1000;
// The next midnight (UTC): Better Auth checks expiry against the real clock, so these invites must still be open by it.
const NOW = Math.ceil(Date.now() / DAY) * DAY;
const LATER = NOW + 60 * 60 * 1000;
/** How the command prints a time within a second of a midnight. */
const printed = (time: number) => `${new Date(time).toISOString().slice(0, 10)}T00:00:00Z`;

function openAuth() {
  const db = emptyMemoryDb();
  const settings = parseAuthConfig(authEnv());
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
  beforeEach(async () => {
    ({ db, config, auth } = openAuth());
    context = await auth.$context;
    await createOwner(auth, OWNER_EMAIL, OWNER_PASSWORD);
    await (await auth.$context).internalAdapter.createUser(
      { email: "taken@example.com", name: "Member", emailVerified: false, role: "member" },
      { method: "email-password" },
    );
  });

  test("anything but <email> with no role, member or premium, list or cancel <email> prints the usage, exits 1 and writes nothing", async () => {
    const unchanged = stored();
    for (const args of [[], ["list", "extra"], ["cancel"], ["cancel", MEMBER, "extra"], [MEMBER, "extra"], [MEMBER, "owner"], [MEMBER, "Premium"], [MEMBER, "premium", "extra"]]) {
      assert.deepEqual(await run(context, config, args), { code: 1, said: [INVITE_USAGE] }, args.join(" "));
    }
    assert.equal(stored(), unchanged);
  });

  test("an invite prints the link once, with when it ends and who it is for", async () => {
    const { code, said } = await run(context, config, [` ${MEMBER.toUpperCase()} `]);
    assert.equal(code, 0);
    const token = tokenOf(said);
    assert.deepEqual(said, [
      `Invite for ${MEMBER} (member): works until ${printed(NOW + INVITE_TTL_MS)} (7 days), once.`,
      `  ${ORIGIN}/sign-in#invite=${token}`,
      `Send it yourself; anyone with the link can register as ${MEMBER}.`,
    ]);
    // The token shows once, inside the link, and is stored only as its hash.
    assert.equal(said.join("\n").split(token).length, 2);
    assert.ok(!stored().includes(token));
    assert.deepEqual((await readInvite(context, token, NOW))?.record, {
      kind: "invite",
      email: MEMBER,
      role: "member",
      createdAt: NOW,
      wrongCodes: 0,
    });
  });

  test("premium makes a premium invite, and member the same as none", async () => {
    const premium = await run(context, config, ["premium@example.com", "premium"]);
    assert.equal(premium.code, 0);
    assert.equal(premium.said[0], `Invite for premium@example.com (premium): works until ${printed(NOW + INVITE_TTL_MS)} (7 days), once.`);
    assert.equal((await readInvite(context, tokenOf(premium.said), NOW))?.record.role, "premium");
    const member = await run(context, config, ["plain@example.com", "member"]);
    assert.equal(member.said[0], `Invite for plain@example.com (member): works until ${printed(NOW + INVITE_TTL_MS)} (7 days), once.`);
    assert.equal((await readInvite(context, tokenOf(member.said), NOW))?.record.role, "member");
  });

  test("a second invite for the email says the first one no longer works, and it doesn't", async () => {
    const { said: first } = await run(context, config, ["other@example.com"]);
    const { code, said } = await run(context, config, ["other@example.com"], NOW + 1);
    assert.equal(code, 0);
    assert.equal(said.at(-1), "The earlier invite for other@example.com no longer works.");
    assert.equal(await readInvite(context, tokenOf(first), NOW + 1), null);
    assert.ok(await readInvite(context, tokenOf(said), NOW + 1));
  });

  test("list shows each open invite with its role, oldest first, and no token", async () => {
    await run(context, config, [MEMBER, "premium"]);
    await run(context, config, ["other@example.com"], NOW + 1);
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
        role: "member",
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
      `${MEMBER} (premium): ${times}, setup started no, wrong codes 0/5`,
      `other@example.com (member): ${times}, setup started no, wrong codes 0/5`,
      `started@example.com (member): ${times}, setup started yes, wrong codes 2/5`,
      `newer@example.com (member): ${times}, setup started no, wrong codes 0/5`,
    ]);
    assert.doesNotMatch(said.join("\n"), /[A-Za-z0-9]{32}/);
    assert.equal(stored(), unchanged);
    assert.deepEqual(await run(context, config, ["list"], NOW + 3 + INVITE_TTL_MS), {
      code: 0,
      said: ["No open invites."],
    });
  });

  test("cancel ends the email's invite; one with none exits 1", async () => {
    const others = async () => JSON.stringify((await listInvites(context, LATER)).filter((invite) => invite.email !== "cancel.me@example.com"));
    const { said: kept } = await run(context, config, [MEMBER]);
    const { said: invited } = await run(context, config, ["cancel.me@example.com"]);
    const othersBefore = await others();
    assert.deepEqual(await run(context, config, ["cancel", " Cancel.Me@example.com "], LATER), {
      code: 0,
      said: ["Cancelled the invite for cancel.me@example.com."],
    });
    assert.equal(await readInvite(context, tokenOf(invited), LATER), null);
    assert.deepEqual(await run(context, config, ["cancel", "Cancel.Me@example.com"], LATER), {
      code: 1,
      said: ["No open invite for cancel.me@example.com."],
    });
    assert.equal(await others(), othersBefore);
    assert.ok(await readInvite(context, tokenOf(kept), LATER));
  });

  test("the owner's email, a taken email and a non-email are refused, and nothing is written", async () => {
    await (await auth.$context).internalAdapter.createUser(
      { email: "premium@example.com", name: "Premium", emailVerified: false, role: "premium" },
      { method: "email-password" },
    );
    const unchanged = stored();
    await assert.rejects(run(context, config, [OWNER_EMAIL.toUpperCase()]), /That is the owner's email/);
    await assert.rejects(run(context, config, ["taken@example.com"]), {
      message: "An account already exists for taken@example.com; it is already a member account.",
    });
    await assert.rejects(run(context, config, [" Taken@example.com ", "premium"]), {
      message:
        "An account already exists for taken@example.com; it is a member account. To make it a premium account, run npm run owner:role taken@example.com premium.",
    });
    await assert.rejects(run(context, config, ["premium@example.com"]), {
      message:
        "An account already exists for premium@example.com; it is a premium account. To make it a member account, run npm run owner:role premium@example.com member.",
    });
    await assert.rejects(run(context, config, ["premium@example.com", "premium"]), {
      message: "An account already exists for premium@example.com; it is already a premium account.",
    });
    for (const email of ["not-an-email", "josé@example.com"]) {
      await assert.rejects(run(context, config, [email]), { message: "That is not an email address." });
    }
    assert.equal(stored(), unchanged);
  });
});

describe("npm run owner:invite's arguments", () => {
  test("are read as <email> with an optional member or premium, list or cancel <email>, and nothing else", () => {
    assert.deepEqual(parseInviteArgs([MEMBER]), { action: "invite", email: MEMBER, role: "member" });
    assert.deepEqual(parseInviteArgs([MEMBER, "member"]), { action: "invite", email: MEMBER, role: "member" });
    assert.deepEqual(parseInviteArgs([MEMBER, "premium"]), { action: "invite", email: MEMBER, role: "premium" });
    assert.deepEqual(parseInviteArgs(["list"]), { action: "list" });
    assert.deepEqual(parseInviteArgs(["cancel", MEMBER]), { action: "cancel", email: MEMBER });
    for (const args of [[], ["list", "extra"], ["cancel"], ["cancel", MEMBER, "extra"], [MEMBER, "extra"], [MEMBER, "owner"], [MEMBER, "premium", "x"]]) {
      assert.equal(parseInviteArgs(args), null, args.join(" "));
    }
  });

  test("a wrong shape prints the usage before any setting is read", () => {
    const script = (args: string[]) =>
      spawnSync(process.execPath, ["--import", "tsx", "scripts/invite.ts", ...args], {
        cwd: new URL("../..", import.meta.url),
        env: { PATH: process.env.PATH ?? "" },
        encoding: "utf8",
      });
    for (const args of [[], [MEMBER, "owner"]]) {
      const usage = script(args);
      assert.deepEqual([usage.status, usage.stdout, usage.stderr], [1, `${INVITE_USAGE}\n`, ""], args.join(" "));
    }
    const list = script(["list"]);
    assert.equal(list.status, 1);
    assert.equal(list.stderr, "Error: Set BETTER_AUTH_URL, BETTER_AUTH_SECRET, DATABASE_URL and AUTH_OWNER_EMAIL.\n");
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
      message:
        "taken@example.com is a member account, not the owner's. Run unset AUTH_OWNER_EMAIL, so the script reads the owner's email from the database.",
    });
    assert.deepEqual([db.verification, said], [[], []]);

    await createOwner(auth, OWNER_EMAIL, OWNER_PASSWORD);
    assert.equal(await runInviteScript(auth, config, [MEMBER], say), 0);
    assert.equal(db.verification.length, 1);
    assert.match(said[0] ?? "", /^Invite for member@example\.com \(member\): works until /);
  });
});
