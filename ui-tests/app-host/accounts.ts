// What the app-host group's servers and specs share; no Playwright imports, since playwright.config.ts reads it.
import { readFileSync } from "node:fs";
import { HOST_PAIRS } from "../../src/hosts";

/**
 * The app-host group's servers: `vite preview` for both local hosts, and the Kotlin fixture behind it
 * (backend/src/testServer/kotlin/com/gahyki/theweb/fixture/AppHostFixture.kt): the real app on API_PORT, and
 * the paths that make members and invites on FIXTURE_PORT.
 */
export const PREVIEW_PORT = 4176;
export const API_PORT = 3002;
export const FIXTURE_PORT = 3003;
const [, local] = HOST_PAIRS;
export const APP = `http://${local.app}:${PREVIEW_PORT}`;
/** The site's build that the preview serves, whose index.html the fixture's gate serves as the landing. */
export const APP_BUILD_DIR = "build/ui-app-host";
export const SITE = `http://${local.site}:${PREVIEW_PORT}`;
/** Written by the fixture once the owner exists; Playwright empties test-results/ before the servers start. Throwaway, like the fixture's database. */
export const OWNER_FILE = new URL("../../test-results/app-host-owner.json", import.meta.url);
/** The fixture's own paths, outside the app: each POST makes a new member or invite, so no two tests, repeats or retries share one. */
export const NEW_MEMBER_PATH = "/test-only/member";
export const NEW_INVITE_PATH = "/test-only/invite";
export const NEW_PREMIUM_INVITE_PATH = "/test-only/premium-invite";
/** Moves a member or premium account to the other role, as owner:role does. */
export const ROLE_PATH = "/test-only/role";

/** Written by the fixture with its OpenID Connect client, the test app, whose redirect URI is the fixture's own callback. */
export const TEST_APP_FILE = new URL("../../test-results/app-host-test-app.json", import.meta.url);

export type Account = { email: string; password: string; totpURI: string };
/** An account's first and last name, which the landing's Account tab shows as "First Last". */
export type Names = { firstName: string; lastName: string };
/** A member the fixture made, with the names it registered with. The owner has none. */
export type Member = Account & Names;
export type Invite = { email: string; token: string };
export type TestApp = { clientId: string; secret: string; redirectUri: string };

export const readOwner = (): Account => JSON.parse(readFileSync(OWNER_FILE, "utf8"));
export const readTestApp = (): TestApp => JSON.parse(readFileSync(TEST_APP_FILE, "utf8"));

async function make<Made>(path: string, body?: object): Promise<Made> {
  const response = await fetch(`http://127.0.0.1:${FIXTURE_PORT}${path}`, { method: "POST", body: body && JSON.stringify(body) });
  if (!response.ok) {
    throw new Error(`${path} answered ${response.status}.`);
  }
  return response.json() as Promise<Made>;
}

/** A member of its own for one test, registered with a real invite and the code for the step before the current one. */
export const newMember = () => make<Member>(NEW_MEMBER_PATH);
/** A member of its own for one test, moved to premium before it signs in. */
export async function newPremium(): Promise<Member> {
  const member = await newMember();
  await make(ROLE_PATH, { email: member.email, role: "premium" });
  return member;
}
/** An open invite of its own for one test. */
export const newInvite = () => make<Invite>(NEW_INVITE_PATH);
/** The same, for a premium account. */
export const newPremiumInvite = () => make<Invite>(NEW_PREMIUM_INVITE_PATH);
