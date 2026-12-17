// What the app-host group's servers and specs share; no Playwright imports, since server.ts and playwright.config.ts read it.
import { readFileSync } from "node:fs";
import { HOST_PAIRS } from "../../src/hosts";

/** The app-host group's two servers: `vite preview` for both local hosts, and the test API behind it (server.ts). */
export const PREVIEW_PORT = 4176;
export const API_PORT = 3002;
const [, local] = HOST_PAIRS;
export const APP = `http://${local.app}:${PREVIEW_PORT}`;
/** The site's build that the preview serves, whose index.html the test API's gate serves as the landing. */
export const APP_BUILD_DIR = "build/ui-app-host";
export const SITE = `http://${local.site}:${PREVIEW_PORT}`;
/** Written by server.ts once the owner exists; Playwright empties test-results/ before the servers start. Throwaway, like the server's database. */
export const OWNER_FILE = new URL("../../test-results/app-host-owner.json", import.meta.url);
/** server.ts's own paths, outside createApp: each POST makes a new member or invite, so no two tests, repeats or retries share one. */
export const NEW_MEMBER_PATH = "/test-only/member";
export const NEW_INVITE_PATH = "/test-only/invite";
export const NEW_PREMIUM_INVITE_PATH = "/test-only/premium-invite";

export type Account = { email: string; password: string; totpURI: string };
export type Invite = { email: string; token: string };

export const readOwner = (): Account => JSON.parse(readFileSync(OWNER_FILE, "utf8"));

async function make<Made>(path: string): Promise<Made> {
  const response = await fetch(`http://127.0.0.1:${API_PORT}${path}`, { method: "POST" });
  if (!response.ok) {
    throw new Error(`${path} answered ${response.status}.`);
  }
  return response.json() as Promise<Made>;
}

/** A member of its own for one test, registered with a real invite. */
export const newMember = () => make<Account>(NEW_MEMBER_PATH);
/** An open invite of its own for one test. */
export const newInvite = () => make<Invite>(NEW_INVITE_PATH);
/** The same, for a premium account. */
export const newPremiumInvite = () => make<Invite>(NEW_PREMIUM_INVITE_PATH);
