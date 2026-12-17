import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { after, beforeEach, describe, test } from "node:test";
import type { BetterAuthOptions } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { parseAuthConfig } from "../../server/authConfig.js";
import { type Auth, createAuth } from "../../server/betterAuth.js";
import { parseRoleArgs, ROLE_USAGE, runRoleScript } from "../../scripts/roleCommand.js";
import { createOwner } from "../../scripts/ownerSetup.js";
import {
  authEnv,
  cookieHeader,
  cookiesOf,
  emptyMemoryDb,
  OWNER_EMAIL,
  OWNER_PASSWORD,
  SANDBOX_MENU,
  startAuthApi,
  totpCode,
} from "../helpers/authHarness.js";
import { freshDatabase, skipPostgres } from "../helpers/postgresHarness.js";

const MEMBER = "member@example.com";
const config = (() => {
  const settings = parseAuthConfig(authEnv());
  assert.ok("config" in settings);
  return settings.config;
})();

/** Runs owner:role with `args`; returns the exit code and each line it said. */
async function run(auth: Auth, args: string[], ownerEmail = config.ownerEmail) {
  const said: string[] = [];
  const code = await runRoleScript(auth, { ownerEmail }, args, (text) => said.push(text));
  return { code, said };
}

function roleTests(open: () => Promise<{ auth: Auth; users: () => Promise<Record<string, unknown>[]> }>) {
  let auth: Auth;
  let users: () => Promise<Record<string, unknown>[]>;
  /** Each account's email, name and role, by email. */
  const accounts = async () =>
    (await users()).map(({ email, name, role }) => ({ email, name, role })).sort((a, b) => String(a.email).localeCompare(String(b.email)));
  beforeEach(async () => {
    ({ auth, users } = await open());
    await createOwner(auth, OWNER_EMAIL, OWNER_PASSWORD);
    await (await auth.$context).internalAdapter.createUser(
      { email: MEMBER, name: "Member", emailVerified: false, role: "member" },
      { method: "email-password" },
    );
  });

  test("premium makes a member premium, member makes them a member again, and the name follows", async () => {
    assert.deepEqual(await run(auth, [` ${MEMBER.toUpperCase()} `, "premium"]), {
      code: 0,
      said: [`${MEMBER} is now a premium account; it was a member account. Their sessions stay, and their next page uses the new role.`],
    });
    assert.deepEqual(await accounts(), [
      { email: MEMBER, name: "Premium", role: "premium" },
      { email: OWNER_EMAIL, name: "Owner", role: "owner" },
    ]);
    assert.deepEqual(await run(auth, [MEMBER, "premium"]), { code: 0, said: [`${MEMBER} is already a premium account.`] });
    assert.deepEqual(await run(auth, [MEMBER, "member"]), {
      code: 0,
      said: [`${MEMBER} is now a member account; it was a premium account. Their sessions stay, and their next page uses the new role.`],
    });
    assert.deepEqual(await accounts(), [
      { email: MEMBER, name: "Member", role: "member" },
      { email: OWNER_EMAIL, name: "Owner", role: "owner" },
    ]);
  });

  test("the owner's email, an email with no account and a wrong shape change nothing", async () => {
    const unchanged = JSON.stringify(await accounts());
    for (const role of ["premium", "member"]) {
      await assert.rejects(run(auth, [OWNER_EMAIL.toUpperCase(), role]), {
        message: "That is the owner's email; the owner's role can't change.",
      });
    }
    await assert.rejects(run(auth, ["nobody@example.com", "premium"]), { message: "No account for nobody@example.com." });
    for (const args of [[], [MEMBER], [MEMBER, "owner"], [MEMBER, "Premium"], [MEMBER, "premium", "extra"]]) {
      assert.deepEqual(await run(auth, args), { code: 1, said: [ROLE_USAGE] }, args.join(" "));
    }
    assert.equal(JSON.stringify(await accounts()), unchanged);
  });

  test("it needs the owner account, as the other owner scripts do", async () => {
    const unchanged = JSON.stringify(await accounts());
    await assert.rejects(run(auth, [MEMBER, "premium"], "someone@example.com"), {
      message:
        `The owner account is for ${OWNER_EMAIL}; run unset AUTH_OWNER_EMAIL, so the script reads it from the database,` +
        " or change the owner's email.",
    });
    await assert.rejects(run(auth, [OWNER_EMAIL, "premium"], MEMBER), {
      message: `${MEMBER} is a member account, not the owner's. Run unset AUTH_OWNER_EMAIL, so the script reads the owner's email from the database.`,
    });
    assert.equal(JSON.stringify(await accounts()), unchanged);
  });

  test("an account that becomes the owner's after the script reads it is left as it is", async () => {
    const { internalAdapter } = await auth.$context;
    const read = internalAdapter.findUserByEmail;
    internalAdapter.findUserByEmail = async (email, options) => {
      const found = await read(email, options);
      if (email === MEMBER) {
        await internalAdapter.updateUserByEmail(OWNER_EMAIL, { role: "member" });
        await internalAdapter.updateUserByEmail(MEMBER, { role: "owner" });
      }
      return found;
    };
    await assert.rejects(run(auth, [MEMBER, "premium"]), {
      message: `${MEMBER}'s account changed while this ran; nothing changed. Run the command again.`,
    });
    assert.deepEqual(await accounts(), [
      { email: MEMBER, name: "Member", role: "owner" },
      { email: OWNER_EMAIL, name: "Owner", role: "member" },
    ]);
  });
}

describe("npm run owner:role (memory)", () => {
  const db = emptyMemoryDb();
  roleTests(async () => {
    for (const rows of Object.values(db)) {
      rows.length = 0;
    }
    return { auth: createAuth(config, memoryAdapter(db), "script"), users: async () => db.user as Record<string, unknown>[] };
  });

  test("with no owner account yet, it says to make one and changes nothing", async () => {
    const empty = emptyMemoryDb();
    const auth = createAuth(config, memoryAdapter(empty), "script");
    await (await auth.$context).internalAdapter.createUser(
      { email: MEMBER, name: "Member", emailVerified: false, role: "member" },
      { method: "email-password" },
    );
    await assert.rejects(run(auth, [MEMBER, "premium"]), { message: `No account for ${OWNER_EMAIL}. Run npm run owner:create.` });
    assert.equal((empty.user as { role?: string }[])[0]?.role, "member");
  });

  test("an account with the owner role at another email is never changed", async () => {
    const auth = createAuth(config, memoryAdapter(db), "script");
    // Postgres's one-owner index stops this; the script doesn't count on it.
    await (await auth.$context).internalAdapter.createUser(
      { email: "other.owner@example.com", name: "Owner", emailVerified: true, role: "owner" },
      { method: "email-password" },
    );
    const unchanged = JSON.stringify(db.user);
    await assert.rejects(run(auth, ["other.owner@example.com", "premium"]), {
      message: "other.owner@example.com isn't a member or premium account; only those change role.",
    });
    assert.equal(JSON.stringify(db.user), unchanged);
  });
});

describe("npm run owner:role (Postgres)", { skip: skipPostgres }, () => {
  const databases: Awaited<ReturnType<typeof freshDatabase>>[] = [];
  after(() => Promise.all(databases.map((database) => database.drop())));
  roleTests(async () => {
    const database = await freshDatabase();
    databases.push(database);
    return {
      auth: createAuth(config, database.pool, "script"),
      users: async () => (await database.pool.query('select "email", "name", "role" from "user"')).rows,
    };
  });
});

describe("a role change and a signed-in account", () => {
  test("the account's next /api/me has the new role and its menu, without signing in again", async () => {
    const database: BetterAuthOptions["database"] = memoryAdapter(emptyMemoryDb());
    const api = await startAuthApi(database);
    try {
      await api.setUpOwner();
      const member = await api.registerMember(MEMBER, "a member's long passphrase");
      const first = await api.post("/sign-in/email", { email: member.email, password: member.password });
      const second = await api.post("/two-factor/verify-totp", { code: totpCode(member.totpURI) }, { cookie: cookieHeader(cookiesOf(first)) });
      assert.equal(second.status, 200);
      const cookie = cookieHeader(cookiesOf(second));
      const me = async () => (await api.me(cookie)).json();
      assert.deepEqual(await me(), { email: MEMBER, role: "member", menu: SANDBOX_MENU });
      assert.equal((await run(api.scriptAuth, [MEMBER, "premium"])).code, 0);
      assert.deepEqual(await me(), { email: MEMBER, role: "premium", menu: SANDBOX_MENU });
      assert.equal((await run(api.scriptAuth, [MEMBER, "member"])).code, 0);
      assert.deepEqual(await me(), { email: MEMBER, role: "member", menu: SANDBOX_MENU });
    } finally {
      await api.api.close();
    }
  });
});

describe("npm run owner:role's arguments", () => {
  test("are <email> and premium or member, nothing else; the owner role is never one", () => {
    assert.deepEqual(parseRoleArgs([MEMBER, "premium"]), { email: MEMBER, role: "premium" });
    assert.deepEqual(parseRoleArgs([MEMBER, "member"]), { email: MEMBER, role: "member" });
    for (const args of [[], [MEMBER], [MEMBER, "owner"], [MEMBER, "admin"], [MEMBER, "premium", "x"], ["premium", MEMBER]]) {
      assert.equal(parseRoleArgs(args), null, args.join(" "));
    }
  });

  test("a wrong shape prints the usage before any setting is read", () => {
    const script = (args: string[]) =>
      spawnSync(process.execPath, ["--import", "tsx", "scripts/role.ts", ...args], {
        cwd: new URL("../..", import.meta.url),
        env: { PATH: process.env.PATH ?? "" },
        encoding: "utf8",
      });
    for (const args of [[], [MEMBER, "owner"]]) {
      const usage = script(args);
      assert.deepEqual([usage.status, usage.stdout, usage.stderr], [1, `${ROLE_USAGE}\n`, ""], args.join(" "));
    }
    const shaped = script([MEMBER, "premium"]);
    assert.equal(shaped.status, 1);
    assert.equal(shaped.stderr, "Error: Set BETTER_AUTH_URL, BETTER_AUTH_SECRET, DATABASE_URL and AUTH_OWNER_EMAIL.\n");
  });
});
