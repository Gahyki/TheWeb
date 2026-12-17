import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { after, describe, test } from "node:test";
import { createOTP } from "@better-auth/utils/otp";
import { betterAuth } from "better-auth";
import { generateRandomString, symmetricEncrypt } from "better-auth/crypto";
import { parseAuthConfig } from "../../server/authConfig.js";
import { createAuth, createAuthOptions } from "../../server/betterAuth.js";
import { ACCOUNT_ROLES } from "../../server/registrationContract.js";
import { runInviteScript } from "../../scripts/inviteCommand.js";
import { checkOwner, createOwnerIfMissing, requireOwner, resetOwner, signOutEverywhere } from "../../scripts/ownerSetup.js";
import { runRoleScript } from "../../scripts/roleCommand.js";
import {
  authEnv,
  cookieHeader,
  migrationFiles,
  NEW_PASSWORD,
  OWNER_EMAIL,
  OWNER_PASSWORD,
  resetPrompts,
  startAuthApi,
  totpCode,
} from "../helpers/authHarness.js";
import { freshDatabase, skipPostgres } from "../helpers/postgresHarness.js";

/** npm run db:migrate against `url`. */
const dbMigrate = (url: string) =>
  spawnSync(process.execPath, ["--import", "tsx", "scripts/db-migrate.ts"], {
    cwd: new URL("../..", import.meta.url),
    env: { PATH: process.env.PATH ?? "", DATABASE_URL_UNPOOLED: url },
    encoding: "utf8",
    timeout: 30_000,
  });

describe("db/migrations on Postgres", { skip: skipPostgres }, () => {
  const databases: Awaited<ReturnType<typeof freshDatabase>>[] = [];
  after(() => Promise.all(databases.map((database) => database.drop())));
  /** A database at the first `count` migrations, recorded the way db:migrate records them. */
  const migratedTo = async (count: number) => {
    const database = await freshDatabase(count);
    databases.push(database);
    await database.pool.query('create table "schemaMigration" ("name" text primary key, "appliedAt" timestamptz not null default now())');
    for (const { name } of (await migrationFiles()).slice(0, count)) {
      await database.pool.query('insert into "schemaMigration" ("name") values ($1)', [name]);
    }
    return database;
  };

  test("a migration keeps the release before it running: a column it adds to an existing table is nullable or has a default", async () => {
    const { pool } = await migratedTo(0);
    const columns = async () =>
      (
        await pool.query<{ table_name: string; column_name: string; is_nullable: string; column_default: string | null }>(
          `select "table_name", "column_name", "is_nullable", "column_default" from information_schema.columns where "table_schema" = 'public'`,
        )
      ).rows;
    const required: string[] = [];
    for (const { name, sql } of await migrationFiles()) {
      const before = await columns();
      await pool.query(sql);
      for (const column of await columns()) {
        const onOldTable = before.some((old) => old.table_name === column.table_name);
        const isNew = !before.some((old) => old.table_name === column.table_name && old.column_name === column.column_name);
        if (onOldTable && isNew && column.is_nullable === "NO" && column.column_default === null) {
          required.push(`${name}: ${column.table_name}.${column.column_name}`);
        }
      }
    }
    // Better Auth refuses to run when a column it doesn't write is required, and the release before doesn't write it.
    assert.deepEqual(required, []);
  });

  test("on a database at 0002, the owner scripts say to migrate; db:migrate then makes its account the owner", async () => {
    const database = await migratedTo(2);
    const { pool } = database;
    const env = authEnv();
    const settings = parseAuthConfig(env);
    assert.ok("config" in settings);
    const unmigrated = createAuth(settings.config, pool, "script");
    const context = await unmigrated.$context;
    // The owner the way 0002-era owner:create left it: a password and a verified TOTP, and no role.
    const secret = generateRandomString(32);
    const encrypt = (data: string) => symmetricEncrypt({ key: context.secretConfig, data });
    await pool.query(`insert into "user" ("id", "name", "email", "emailVerified", "twoFactorEnabled") values ('owner', 'Owner', $1, true, true)`, [
      OWNER_EMAIL,
    ]);
    await pool.query(
      `insert into "account" ("id", "accountId", "providerId", "userId", "password", "updatedAt") values ('account', 'owner', 'credential', 'owner', $1, now())`,
      [await context.password.hash(OWNER_PASSWORD)],
    );
    await pool.query(`insert into "twoFactor" ("id", "secret", "backupCodes", "userId", "verified") values ('twoFactor', $1, $2, 'owner', true)`, [
      await encrypt(secret),
      await encrypt("[]"),
    ]);

    const toMigrate = (error: Error) =>
      /^The database is missing a migration; run npm run db:migrate\.\n\nDatabase schema mismatch[\s\S]*user\.role/.test(error.message) &&
      !error.message.includes("npx auth");
    const prompts = resetPrompts(async () => NEW_PASSWORD);
    await assert.rejects(signOutEverywhere(unmigrated, OWNER_EMAIL), toMigrate);
    await assert.rejects(createOwnerIfMissing(unmigrated, OWNER_EMAIL, prompts), toMigrate);
    await assert.rejects(resetOwner(unmigrated, settings.config, prompts), toMigrate);
    await assert.rejects(checkOwner(unmigrated, settings.config, prompts, { fetch: async () => assert.fail("sent a request") }), toMigrate);
    await assert.rejects(runInviteScript(unmigrated, settings.config, ["member@example.com"], (text) => prompts.say(text)), toMigrate);
    assert.deepEqual([prompts.asked, prompts.said], [[], []]);
    assert.equal((await pool.query('select 1 from "verification"')).rowCount, 0);

    const migrated = dbMigrate(database.url);
    assert.equal(migrated.status, 0, migrated.stderr);
    assert.match(migrated.stdout, /^Applied 0003_user_role\.sql\.$/m);
    assert.deepEqual((await pool.query('select "id", "role" from "user"')).rows, [{ id: "owner", role: "owner" }]);
    assert.equal((await requireOwner(createAuth(settings.config, pool, "script"), OWNER_EMAIL)).user.id, "owner");
    const harness = await startAuthApi(pool, env);
    try {
      const uri = createOTP(secret, { digits: 6, period: 30 }).url("issuer", OWNER_EMAIL);
      const { second, cookies } = await harness.signIn({ path: "/two-factor/verify-totp", code: totpCode(uri) });
      assert.equal(second.status, 200);
      assert.deepEqual(await (await harness.me(cookieHeader(cookies))).json(), {
        email: OWNER_EMAIL,
        role: "owner",
        menu: [{ path: "/sandbox", label: "Sandbox" }],
      });
    } finally {
      await harness.api.close();
    }
  });

  test("on a database at 0002 with two accounts, 0003 fails and leaves it at 0002", async () => {
    const database = await migratedTo(2);
    const { pool } = database;
    for (const id of ["one", "two"]) {
      await pool.query(`insert into "user" ("id", "name", "email", "emailVerified") values ($1, $1, $2, true)`, [id, `${id}@example.com`]);
    }
    const migrated = dbMigrate(database.url);
    assert.notEqual(migrated.status, 0);
    assert.match(migrated.stderr, /user_one_owner_idx/);
    const applied = (await pool.query('select "name" from "schemaMigration" order by "name"')).rows.map((row) => row.name);
    assert.deepEqual(applied, (await migrationFiles()).slice(0, 2).map((file) => file.name));
    const role = await pool.query(`select 1 from information_schema.columns where "table_name" = 'user' and "column_name" = 'role'`);
    assert.equal(role.rowCount, 0);
  });

  test("0004 lets an account be premium and keeps one owner and the member default; the release before still runs on it and reads premium as premium", async () => {
    const database = await migratedTo(3);
    const { pool } = database;
    const insert = (id: string, role?: string) =>
      role === undefined
        ? pool.query(`insert into "user" ("id", "name", "email", "emailVerified") values ($1, $1, $2, false)`, [id, `${id}@example.com`])
        : pool.query(`insert into "user" ("id", "name", "email", "emailVerified", "role") values ($1, $1, $2, false, $3)`, [
            id,
            `${id}@example.com`,
            role,
          ]);
    await insert("owner", "owner");
    await assert.rejects(insert("early", "premium"), /user_role_check/);

    const migrated = dbMigrate(database.url);
    assert.equal(migrated.status, 0, migrated.stderr);
    assert.match(migrated.stdout, /^Applied 0004_premium_role\.sql\.$/m);
    await insert("premium", "premium");
    await insert("member", "member");
    await insert("unset");
    await assert.rejects(insert("second", "owner"), /user_one_owner_idx/);
    assert.deepEqual((await pool.query(`select "id", "role" from "user" order by "id"`)).rows, [
      { id: "member", role: "member" },
      { id: "owner", role: "owner" },
      { id: "premium", role: "premium" },
      { id: "unset", role: "member" },
    ]);

    // The release before declares the role as owner or member only. Better Auth checks columns, not values, so it
    // starts, writes as before, and hands its roleOf the stored "premium", which that roleOf refuses.
    const settings = parseAuthConfig(authEnv());
    assert.ok("config" in settings);
    const current = createAuthOptions(settings.config, pool, "script");
    const before = betterAuth({
      ...current,
      user: { additionalFields: { role: { type: ["owner", "member"], required: true, input: false } } },
    });
    const context = await before.$context;
    await context.explicitSchemaCheck?.();
    await context.internalAdapter.createUser(
      { email: "new@example.com", name: "Member", emailVerified: false, role: "member" },
      { method: "email-password" },
    );
    const session = await context.internalAdapter.createSession("premium");
    assert.equal((await context.internalAdapter.findSession(session.token))?.user.role, "premium");
  });

  test("on a database at 0003, owner:invite and owner:role say to migrate and change nothing; after db:migrate both work", async () => {
    const database = await migratedTo(3);
    const { pool } = database;
    const settings = parseAuthConfig(authEnv());
    assert.ok("config" in settings);
    const auth = createAuth(settings.config, pool, "script");
    const insert = `insert into "user" ("id", "name", "email", "emailVerified", "role") values ($1, $2, $3, false, $4)`;
    await pool.query(insert, ["owner", "Owner", OWNER_EMAIL, "owner"]);
    await pool.query(insert, ["member", "Member", "member@example.com", "member"]);
    const said: string[] = [];
    const say = (text: string) => said.push(text);
    const unapplied = (await migrationFiles()).slice(3).map((file) => file.name);
    const toMigrate = { message: `The database is missing a migration; run npm run db:migrate.\n\nNot applied yet: ${unapplied.join(", ")}.` };
    await assert.rejects(runInviteScript(auth, settings.config, ["premium@example.com", "premium"], say), toMigrate);
    await assert.rejects(runRoleScript(auth, settings.config, ["member@example.com", "premium"], say), toMigrate);
    assert.deepEqual(said, []);
    assert.equal((await pool.query('select 1 from "verification"')).rowCount, 0);

    const migrated = dbMigrate(database.url);
    assert.equal(migrated.status, 0, migrated.stderr);
    assert.equal(await runInviteScript(auth, settings.config, ["premium@example.com", "premium"], say), 0);
    assert.equal(await runRoleScript(auth, settings.config, ["member@example.com", "premium"], say), 0);
    assert.deepEqual((await pool.query(`select "id", "role" from "user" order by "id"`)).rows, [
      { id: "member", role: "premium" },
      { id: "owner", role: "owner" },
    ]);
  });

  test("db:migrate gives up on a table another transaction holds, and leaves the database as it was", async () => {
    const database = await migratedTo(3);
    const holder = await database.pool.connect();
    try {
      await holder.query("begin");
      await holder.query('select count(*) from "user"');
      const stopped = dbMigrate(database.url);
      assert.notEqual(stopped.status, 0);
      assert.match(stopped.stderr, /canceling statement due to lock timeout/);
    } finally {
      await holder.query("rollback");
      holder.release();
    }
    const applied = (await database.pool.query('select "name" from "schemaMigration" order by "name"')).rows.map((row) => row.name);
    assert.deepEqual(applied, (await migrationFiles()).slice(0, 3).map((file) => file.name));
    const migrated = dbMigrate(database.url);
    assert.equal(migrated.status, 0, migrated.stderr);
    assert.match(migrated.stdout, /^Applied 0004_premium_role\.sql\.$/m);
  });

  test("a migrated database allows each role in ACCOUNT_ROLES and refuses another, so a new role needs its migration", async () => {
    const { pool } = await migratedTo((await migrationFiles()).length);
    const insert = (role: string) =>
      pool.query(`insert into "user" ("id", "name", "email", "emailVerified", "role") values ($1, $1, $2, false, $1)`, [role, `${role}@example.com`]);
    for (const role of ACCOUNT_ROLES) {
      await insert(role);
    }
    await assert.rejects(insert("admin"), /user_role_check/);
  });

  test("after 0003, an owner made by an owner script from before invites is a member; the docs' SQL makes it the owner again", async () => {
    const { pool } = await migratedTo((await migrationFiles()).length);
    const settings = parseAuthConfig(authEnv());
    assert.ok("config" in settings);
    const auth = createAuth(settings.config, pool, "script");
    // How those scripts write the account: no role.
    const insert = `insert into "user" ("id", "name", "email", "emailVerified") values ($1, $2, $3, $4)`;
    await pool.query(insert, ["owner", "Owner", OWNER_EMAIL, true]);
    await pool.query(insert, ["member", "Member", "member@example.com", false]);
    await assert.rejects(requireOwner(auth, OWNER_EMAIL), /made by an owner script from before invites/);

    const docs = await readFile(new URL("../../docs/owner-sign-in.md", import.meta.url), "utf8");
    const [promote] = docs.match(/update "user" set "role" = 'owner' where [^`]*/) ?? [];
    assert.ok(promote, "the docs' SQL is missing");
    const run = (email: string) => pool.query(promote.replace("you@example.com", email));
    assert.equal((await run("member@example.com")).rowCount, 0);
    assert.equal((await run(OWNER_EMAIL.toUpperCase())).rowCount, 1);
    assert.equal((await requireOwner(auth, OWNER_EMAIL)).user.id, "owner");
  });
});
