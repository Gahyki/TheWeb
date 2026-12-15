// The API for the app-host UI group: the real createApp, sandbox gate included, over an in-memory
// database holding an owner, a member and two open invites. Test only: never deployed, and bound to
// loopback. It writes the accounts to ACCOUNTS_FILE once they exist, then starts listening.
import { randomBytes } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createApp } from "../../server/app.js";
import { parseAuthConfig } from "../../server/authConfig.js";
import { createAuth } from "../../server/betterAuth.js";
import { createInvite } from "../../server/inviteStore.js";
import {
  REGISTER_FINISH_PATH,
  REGISTER_START_PATH,
  type RegisterStartResponse,
} from "../../server/registrationContract.js";
import { beginTotpEnrollment, createOwner, finishTotpEnrollment } from "../../scripts/ownerSetup.js";
import { ACCOUNTS_FILE, API_PORT, APP, type Accounts, SITE, totpCode } from "./accounts.js";

const password = () => randomBytes(18).toString("base64url");
const env: NodeJS.ProcessEnv = {
  BETTER_AUTH_URL: APP,
  BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
  DATABASE_URL: "postgres://unused@127.0.0.1:5432/unused",
  AUTH_OWNER_EMAIL: "owner@example.com",
  APP_ORIGIN: SITE,
};
const settings = parseAuthConfig(env, []);
if (!("config" in settings)) {
  throw new Error("The app-host test settings are invalid.");
}
const database = memoryAdapter({
  user: [],
  session: [],
  account: [],
  verification: [],
  twoFactor: [],
  rateLimit: [],
  authEvent: [],
});
const scriptAuth = createAuth(settings.config, database, "script");
const httpAuth = createAuth(settings.config, database);
const plenty = { perMinute: 10_000, perHour: 10_000 };
const app = createApp({
  env,
  authDatabase: database,
  signInBudget: plenty,
  registerBudget: plenty,
  // Never GitHub: the specs stub /api/github anyway.
  githubFetch: () => Promise.reject(new Error("No network in the app-host tests.")),
});

const owner = { email: settings.config.ownerEmail, password: password(), totpURI: "" };
await createOwner(scriptAuth, owner.email, owner.password);
const enrollment = await beginTotpEnrollment(scriptAuth, owner.email, owner.password);
await finishTotpEnrollment(scriptAuth, enrollment, () => totpCode(enrollment.totpURI));
owner.totpURI = enrollment.totpURI;

/** Registers `email` with a real invite, the way the invitee's browser does. */
async function register(email: string) {
  const context = await scriptAuth.$context;
  const { token } = await createInvite(context, owner.email, email);
  const post = async (path: string, body: object) => {
    const response = await httpAuth.handler(
      new Request(`${APP}/api/auth${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: APP, "x-forwarded-for": "10.255.255.1" },
        body: JSON.stringify(body),
      }),
    );
    if (response.status !== 200) {
      throw new Error(`${path} answered ${response.status}.`);
    }
    return response.json();
  };
  const memberPassword = password();
  const { totpURI } = (await post(REGISTER_START_PATH, { token })) as RegisterStartResponse;
  await post(REGISTER_FINISH_PATH, { token, password: memberPassword, code: totpCode(totpURI) });
  return { email, password: memberPassword, totpURI };
}

const member = await register("member@example.com");
const invites = [];
for (const email of ["invitee-1@example.com", "invitee-2@example.com"]) {
  const { token } = await createInvite(await scriptAuth.$context, owner.email, email);
  invites.push({ email, token });
}
await mkdir(new URL(".", ACCOUNTS_FILE), { recursive: true });
await rm(ACCOUNTS_FILE, { force: true });
await writeFile(ACCOUNTS_FILE, JSON.stringify({ owner, member, invites } satisfies Accounts), { mode: 0o600, flag: "wx" });

createServer(app).listen(API_PORT, "127.0.0.1", () => {
  console.log(`App-host test API listening on 127.0.0.1:${API_PORT}`);
});
