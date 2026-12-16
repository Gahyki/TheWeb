import { randomBytes } from "node:crypto";
import { createPool } from "../../server/betterAuth.js";
import { migrations } from "./authHarness.js";

const serverUrl = process.env.TEST_DATABASE_URL;

/** For describe(): skip without TEST_DATABASE_URL, except in CI, where it must be set. */
export const skipPostgres = !serverUrl && !process.env.GITHUB_ACTIONS && "TEST_DATABASE_URL is not set";

/**
 * A new database with db/migrations applied (only the first `applied` of them, if given), on
 * TEST_DATABASE_URL's local server, so test files running at once never share tables.
 * `drop` ends the pool and deletes the database.
 */
export async function freshDatabase(applied?: number) {
  if (!serverUrl || !["localhost", "127.0.0.1"].includes(new URL(serverUrl).hostname)) {
    throw new Error("TEST_DATABASE_URL must be set to a local database.");
  }
  const name = `test_${randomBytes(6).toString("hex")}`;
  const admin = createPool(serverUrl);
  await admin.query(`create database "${name}"`);
  const url = new URL(serverUrl);
  url.pathname = `/${name}`;
  const pool = createPool(url.href);
  const drop = async () => {
    await pool.end();
    await admin.query(`drop database "${name}" with (force)`);
    await admin.end();
  };
  try {
    for (const sql of (await migrations()).slice(0, applied)) {
      await pool.query(sql);
    }
  } catch (error) {
    await drop();
    throw error;
  }
  return { pool, url: url.href, drop };
}
