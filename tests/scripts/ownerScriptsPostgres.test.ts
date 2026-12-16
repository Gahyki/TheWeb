import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, test } from "node:test";
import { parseAuthConfig } from "../../server/authConfig.js";
import { type Auth, createAuth } from "../../server/betterAuth.js";
import { createOwner, requireOwner } from "../../scripts/ownerSetup.js";
import { authEnv, NEW_PASSWORD, OWNER_EMAIL, OWNER_PASSWORD } from "../helpers/authHarness.js";
import { freshDatabase, skipPostgres } from "../helpers/postgresHarness.js";

const MEMBER = "member@example.com";

// The rules themselves run on Postgres in ownerScripts.test.ts; these need the database's own constraints.
describe("one owner, held by Postgres", { skip: skipPostgres }, () => {
  let database: Awaited<ReturnType<typeof freshDatabase>>;
  let auth: Auth;
  const roles = async () =>
    (await database.pool.query('select "email", "role" from "user" order by "email"')).rows;
  beforeEach(async () => {
    database = await freshDatabase();
    const settings = parseAuthConfig(authEnv());
    assert.ok("config" in settings);
    auth = createAuth(settings.config, database.pool, "script");
    const { internalAdapter } = await auth.$context;
    await internalAdapter.createUser(
      { email: MEMBER, name: "Member", emailVerified: false, role: "member", twoFactorEnabled: true },
      { method: "email-password" },
    );
  });
  afterEach(() => database?.drop());

  test("two owner:creates at once leave exactly one owner, with a password, and no stray rows", async () => {
    const results = await Promise.allSettled([
      createOwner(auth, OWNER_EMAIL, OWNER_PASSWORD),
      createOwner(auth, "second@example.com", NEW_PASSWORD),
    ]);
    const created = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
    const refused = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
    assert.equal(created.length, 1);
    assert.match(String(refused[0]), /user_one_owner_idx|An account already exists for the owner/);
    const [owner] = created;
    assert.deepEqual(await roles(), [
      { email: MEMBER, role: "member" },
      { email: owner.email, role: "owner" },
    ].sort((a, b) => a.email.localeCompare(b.email)));
    const accounts = await database.pool.query('select "userId" from "account"');
    assert.deepEqual(accounts.rows, [{ userId: owner.id }]);
    assert.equal((await requireOwner(auth, owner.email)).user.id, owner.id);
  });

  test("when owner:create's own check misses the owner, the one-owner index still refuses", async () => {
    await createOwner(auth, OWNER_EMAIL, OWNER_PASSWORD);
    const unchanged = await roles();
    const { internalAdapter } = await auth.$context;
    const { listUsers } = internalAdapter;
    internalAdapter.listUsers = async () => [];
    try {
      await assert.rejects(createOwner(auth, "third@example.com", NEW_PASSWORD), /user_one_owner_idx/);
    } finally {
      internalAdapter.listUsers = listUsers;
    }
    assert.deepEqual(await roles(), unchanged);
    assert.equal((await database.pool.query('select "userId" from "account"')).rowCount, 1);
  });

  test("a member can't be turned into a second owner, even past the scripts", async () => {
    await createOwner(auth, OWNER_EMAIL, OWNER_PASSWORD);
    const unchanged = await roles();
    await assert.rejects(
      database.pool.query(`update "user" set "role" = 'owner' where "email" = $1`, [MEMBER]),
      /user_one_owner_idx/,
    );
    await assert.rejects(
      database.pool.query(`update "user" set "role" = 'admin' where "email" = $1`, [MEMBER]),
      /user_role_check/,
    );
    assert.deepEqual(await roles(), unchanged);
  });

  test("the docs' SQL moves the owner, and only the owner, to an email typed with capitals", async () => {
    await createOwner(auth, OWNER_EMAIL, OWNER_PASSWORD);
    const docs = await readFile(new URL("../../docs/owner-sign-in.md", import.meta.url), "utf8");
    const [move] = docs.match(/update "user" set "email" = [^`]*/) ?? [];
    assert.ok(move, "the docs' SQL is missing");
    assert.equal((await database.pool.query(move.replace("you@example.com", "Moved@Example.com"))).rowCount, 1);
    assert.deepEqual(await roles(), [
      { email: MEMBER, role: "member" },
      { email: "moved@example.com", role: "owner" },
    ]);
    assert.equal((await requireOwner(auth, "moved@example.com")).user.email, "moved@example.com");
  });
});
