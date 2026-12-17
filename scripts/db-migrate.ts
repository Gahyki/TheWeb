// Applies db/migrations/*.sql in name order, each in its own transaction, once.
// Use the provider's direct (unpooled) connection string; on a terminal, it asks for one the shell doesn't export.
import { readdir, readFile } from "node:fs/promises";
import { parseDatabaseUrl } from "../server/authConfig.js";
import { createPool } from "../server/betterAuth.js";
import { databaseUrlOf, printStopsPlainly, terminalPrompts } from "./ownerScript.js";

printStopsPlainly();
const databaseUrl = await databaseUrlOf(process.env, terminalPrompts);
if (!databaseUrl) {
  throw new Error("Set DATABASE_URL_UNPOOLED (or DATABASE_URL).");
}
const directory = new URL("../db/migrations/", import.meta.url);
const files = (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort();
const pool = createPool(parseDatabaseUrl(databaseUrl));
const client = await pool.connect();
try {
  await client.query(
    'create table if not exists "schemaMigration" ("name" text primary key, "appliedAt" timestamptz not null default now())',
  );
  const applied = new Set(
    (await client.query<{ name: string }>('select "name" from "schemaMigration"')).rows.map((row) => row.name),
  );
  for (const name of files) {
    if (applied.has(name)) {
      continue;
    }
    const sql = await readFile(new URL(name, directory), "utf8");
    await client.query("begin");
    try {
      // Waiting for a table another transaction holds ends after 5 s, so queries on that table don't queue behind this for long.
      await client.query("set local lock_timeout = '5s'");
      await client.query(sql);
      await client.query('insert into "schemaMigration" ("name") values ($1)', [name]);
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
    console.log(`Applied ${name}.`);
  }
  console.log("Database is up to date.");
} finally {
  client.release();
  await pool.end();
}
