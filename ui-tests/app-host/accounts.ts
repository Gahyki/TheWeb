// What the app-host group's servers and specs share; no Playwright imports, since server.ts and playwright.config.ts read it.
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { HOST_PAIRS } from "../../src/hosts";

/** The app-host group's two servers: `vite preview` for both local hosts, and the test API behind it (server.ts). */
export const PREVIEW_PORT = 4176;
export const API_PORT = 3002;
const [, local] = HOST_PAIRS;
export const APP = `http://${local.app}:${PREVIEW_PORT}`;
export const SITE = `http://${local.site}:${PREVIEW_PORT}`;
/** Written by server.ts once its accounts exist, readable only by this user; Playwright empties test-results/ before the servers start. */
export const ACCOUNTS_FILE = new URL("../../test-results/app-host-accounts.json", import.meta.url);

export type Account = { email: string; password: string; totpURI: string };
export type Accounts = { owner: Account; member: Account; invites: { email: string; token: string }[] };

export const readAccounts = (): Accounts => JSON.parse(readFileSync(ACCOUNTS_FILE, "utf8"));

/** RFC 6238 code for an otpauth:// URI, or a base32 key, as an authenticator app would compute it. */
export function totpCode(key: string, at = Date.now()) {
  const secret = key.startsWith("otpauth:") ? (new URL(key).searchParams.get("secret") ?? "") : key;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const char of secret.replace(/[=\s]+/g, "").toUpperCase()) {
    bits += alphabet.indexOf(char).toString(2).padStart(5, "0");
  }
  const bytes = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => Number.parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 1000 / 30)));
  const digest = createHmac("sha1", bytes).update(counter).digest();
  const offset = digest[digest.length - 1] & 0xf;
  return ((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).toString().padStart(6, "0");
}
