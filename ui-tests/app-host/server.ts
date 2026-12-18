// The API for the app-host UI group: the real createApp, the app host's gate included, over an in-memory
// database with an owner. Test only: never deployed, and bound to loopback. It writes the owner to
// OWNER_FILE, then starts listening; NEW_MEMBER_PATH and the invite paths make one for each test.
import { randomBytes } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createApp } from "../../server/app.js";
import { parseAuthConfig } from "../../server/authConfig.js";
import { createAuth } from "../../server/betterAuth.js";
import { createInvite } from "../../server/inviteStore.js";
import {
  type InviteRole,
  REGISTER_FINISH_PATH,
  REGISTER_START_PATH,
  type RegisterStartResponse,
} from "../../server/registrationContract.js";
import { beginTotpEnrollment, createOwner, finishTotpEnrollment } from "../../scripts/ownerSetup.js";
import { totpCode } from "../../tests/helpers/totp.js";
import {
  type Account,
  API_PORT,
  APP,
  APP_BUILD_DIR,
  type Invite,
  NEW_INVITE_PATH,
  NEW_MEMBER_PATH,
  NEW_PREMIUM_INVITE_PATH,
  OWNER_FILE,
  SITE,
} from "./accounts.js";

const password = () => randomBytes(18).toString("base64url");
const env: NodeJS.ProcessEnv = {
  BETTER_AUTH_URL: APP,
  BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
  DATABASE_URL: "postgres://unused@127.0.0.1:5432/unused",
  AUTH_OWNER_EMAIL: "owner@example.com",
  APP_ORIGIN: SITE,
};
const settings = parseAuthConfig(env);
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
  // Never GitHub: most specs stub /api/github, and switch.spec runs without stubs to keep the HTTP cache on.
  githubFetch: () => Promise.reject(new Error("No network in the app-host tests.")),
  // The preview's build, as the landing, the same page it serves at /sign-in.
  appDir: fileURLToPath(new URL(`../../${APP_BUILD_DIR}`, import.meta.url)),
});

const owner = { email: settings.config.ownerEmail, password: password(), totpURI: "" };
await createOwner(scriptAuth, owner.email, owner.password);
const enrollment = await beginTotpEnrollment(scriptAuth, owner.email, owner.password);
await finishTotpEnrollment(scriptAuth, enrollment, () => totpCode(enrollment.totpURI));
owner.totpURI = enrollment.totpURI;

let made = 0;

/** A fresh open invite. */
async function invite(role: InviteRole = "member"): Promise<Invite> {
  made += 1;
  const email = `invitee-${made}@example.com`;
  const { token } = await createInvite(await scriptAuth.$context, owner.email, email, role);
  return { email, token };
}

/** A fresh member, registered with a real invite the way the invitee's browser does. */
async function member(): Promise<Account> {
  made += 1;
  const n = made;
  const email = `member-${n}@example.com`;
  const { token } = await createInvite(await scriptAuth.$context, owner.email, email);
  const post = async (path: string, body: object) => {
    const response = await httpAuth.handler(
      new Request(`${APP}/api/auth${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: APP, "x-forwarded-for": `10.255.${(n >> 8) & 255}.${n & 255}` },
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

await mkdir(new URL(".", OWNER_FILE), { recursive: true });
await rm(OWNER_FILE, { force: true });
await writeFile(OWNER_FILE, JSON.stringify(owner satisfies Account), { mode: 0o600, flag: "wx" });

const makers = new Map<string, () => Promise<Account | Invite>>([
  [NEW_MEMBER_PATH, member],
  [NEW_INVITE_PATH, () => invite()],
  [NEW_PREMIUM_INVITE_PATH, () => invite("premium")],
]);
createServer((request, response) => {
  const make = request.method === "POST" ? makers.get(request.url ?? "") : undefined;
  if (!make) {
    app(request, response);
    return;
  }
  make().then(
    (account) => response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(account)),
    (error: unknown) => {
      console.error(`${request.url} failed.`, error);
      response.writeHead(500).end();
    },
  );
}).listen(API_PORT, "127.0.0.1", () => {
  console.log(`App-host test API listening on 127.0.0.1:${API_PORT}`);
});
