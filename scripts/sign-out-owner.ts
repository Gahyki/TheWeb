// Signs the owner out on every device. Needs the same settings as owner:create.
import { parseAuthConfig } from "../server/authConfig.js";
import { createAuth, createPool } from "../server/betterAuth.js";
import { signOutEverywhere } from "./ownerSetup.js";

const env = { ...process.env, DATABASE_URL: process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL };
const settings = parseAuthConfig(env, []);
if (!("config" in settings)) {
  throw new Error(
    "error" in settings
      ? settings.error
      : "Set BETTER_AUTH_URL, BETTER_AUTH_SECRET, DATABASE_URL and AUTH_OWNER_EMAIL.",
  );
}
const pool = createPool(settings.config.databaseUrl);
try {
  await signOutEverywhere(createAuth(settings.config, pool, "script"), settings.config.ownerEmail);
  console.log(`Signed ${settings.config.ownerEmail} out of every session.`);
} finally {
  await pool.end();
}
