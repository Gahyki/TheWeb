// Prints the SQL that brings DATABASE_URL up to the schema Better Auth expects.
// Run it against a database at the current schema (docs/owner-sign-in.md, Schema changes).
import { randomBytes } from "node:crypto";
import { getMigrations } from "better-auth/db/migration";
import { parseDatabaseUrl } from "../server/authConfig.js";
import { createAuthOptions, createPool } from "../server/betterAuth.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error("Set DATABASE_URL.");
}
const pool = createPool(parseDatabaseUrl(databaseUrl));
try {
  const options = createAuthOptions(
    {
      baseURL: "http://localhost:5173",
      secret: randomBytes(32).toString("hex"),
      databaseUrl,
      ownerEmail: "owner@example.com",
      issuer: "localhost",
      trustedOrigins: [],
    },
    pool,
  );
  const { compileMigrations } = await getMigrations(options);
  process.stdout.write(`${await compileMigrations()}\n`);
} finally {
  await pool.end();
}
