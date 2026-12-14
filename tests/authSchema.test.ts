import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { getSchema } from "better-auth/db";
import { parseAuthConfig } from "../server/authConfig.js";
import { createAuthOptions } from "../server/betterAuth.js";
import { authEnv } from "./authHarness.js";

const migrations = new URL("../db/migrations/", import.meta.url);
const files = (await readdir(migrations)).filter((name) => name.endsWith(".sql")).sort();
const sql = (await Promise.all(files.map((name) => readFile(new URL(name, migrations), "utf8")))).join("\n");

/** Column lists of each `create table "name" (...)` statement, plus later `add column`s. */
const tables = new Map(
  [...sql.matchAll(/create table "(\w+)" \((.+)\);/g)].map(([, name, body]) => [
    name,
    new Set([...body.matchAll(/(?:^|, )"(\w+)"/g)].map(([, column]) => column)),
  ]),
);
for (const [, name, column] of sql.matchAll(/alter table "(\w+)" add column "(\w+)"/g)) {
  tables.get(name)?.add(column);
}

test("the committed migrations have every table and column the auth options need", () => {
  const settings = parseAuthConfig(authEnv(), []);
  assert.ok("config" in settings);
  const schema = getSchema(createAuthOptions(settings.config, undefined));
  assert.deepEqual([...tables.keys()].sort(), Object.keys(schema).sort());
  for (const [table, { fields }] of Object.entries(schema)) {
    const columns = tables.get(table);
    assert.ok(columns?.has("id"), `${table}.id`);
    for (const [key, field] of Object.entries(fields)) {
      const column = field.fieldName ?? key;
      assert.ok(columns?.has(column), `${table}.${column}`);
    }
  }
});

test("the session marker and lockout counter can never be NULL", () => {
  assert.match(sql, /"twoFactorVerified" boolean default false not null/);
  assert.match(sql, /"failedVerificationCount" integer default 0 not null/);
});
