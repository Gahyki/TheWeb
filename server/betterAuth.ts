import { betterAuth, type BetterAuthOptions, type BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { createCookieGetter } from "better-auth/cookies";
import { twoFactor } from "better-auth/plugins/two-factor";
import { Pool } from "pg";
import type { AuthConfig } from "./authConfig.js";
import { INVITE_IDENTIFIER_PREFIX } from "./inviteStore.js";
import { registration } from "./registration.js";
import {
  ACCOUNT_ROLES,
  type AccountRole,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  REGISTER_CHECK_PATH,
  REGISTER_FINISH_PATH,
  REGISTER_START_PATH,
  TOTP_ISSUER,
} from "./registrationContract.js";

/**
 * Endpoints the browser may call, with their method. Enrollment, account changes and invites
 * are script-only; registration takes an invite, never a session.
 */
export const HTTP_AUTH_ROUTES: ReadonlyMap<string, "GET" | "POST"> = new Map([
  ["/sign-in/email", "POST"],
  ["/sign-out", "POST"],
  ["/get-session", "GET"],
  ["/two-factor/verify-totp", "POST"],
  ["/two-factor/verify-backup-code", "POST"],
  [REGISTER_CHECK_PATH, "POST"],
  [REGISTER_START_PATH, "POST"],
  [REGISTER_FINISH_PATH, "POST"],
]);

export const SECOND_FACTOR_PATHS: ReadonlySet<string> = new Set([
  "/two-factor/verify-totp",
  "/two-factor/verify-backup-code",
]);

export type AuthCookie = "session_token" | "two_factor";

/** Whether the Cookie header names the cookie Better Auth reads, split the way better-call splits it. */
export function hasAuthCookie(options: BetterAuthOptions, cookieHeader: string | undefined, cookie: AuthCookie) {
  const name = createCookieGetter(options)(cookie).name;
  return cookieHeader?.split(";").some((part) => part.includes("=") && part.split("=", 1)[0].trim() === name) ?? false;
}

/** The sign-in log's table. It has no link to the user, so a reset keeps it. */
const authEventsPlugin = {
  id: "auth-events",
  schema: {
    authEvent: {
      fields: {
        createdAt: { type: "date", required: true, index: true },
        ipAddress: { type: "string", required: false },
        userAgent: { type: "string", required: false },
        path: { type: "string", required: true },
        status: { type: "number", required: true },
        code: { type: "string", required: false },
        // The account's role when the answer is known to be for one; never a user id.
        account: { type: "string", required: false },
        // A counted row's key: client, path, status, code and hour (50 new an hour, then shared).
        bucket: { type: "string", required: false, unique: true },
        count: { type: "number", required: true, defaultValue: 1 },
      },
    },
  },
} satisfies BetterAuthPlugin;

export type AuthMode = "http" | "script";

type HookContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0];

/** The user a code check is for, as the database has it. */
export type CodeStepUser = { id: string; email: string; role?: unknown };

/** The user of each code check, worked out before Better Auth answers it; keyed by the request auth.handler got. */
const codeStepUsers = new WeakMap<Request, CodeStepUser | null>();

/** The code check's user, for the sign-in log: undefined when Better Auth never saw the request, null when it found none. */
export const codeStepUserOf = (request: Request) => codeStepUsers.get(request);

/** The owner's email only as the owner, and every other email only as a premium account or a member; null for any other account. */
export function roleOf(user: { email: string; role?: unknown } | null | undefined, ownerEmail: string): AccountRole | null {
  if (user?.role === "owner") {
    return user.email === ownerEmail ? "owner" : null;
  }
  return (user?.role === "premium" || user?.role === "member") && user.email !== ownerEmail ? user.role : null;
}

/**
 * Whose code this is, the way the two-factor plugin picks: the live session's user, else the
 * pending sign-in's. Read only, and an unsigned cookie stops before the database.
 */
async function codeStepUser(context: HookContext): Promise<CodeStepUser | null> {
  try {
    const { authCookies, createAuthCookie, internalAdapter, secret } = context.context;
    const sessionToken = await context.getSignedCookie(authCookies.sessionToken.name, secret);
    const live = sessionToken ? await internalAdapter.findSession(sessionToken) : null;
    if (live && new Date(live.session.expiresAt).getTime() > Date.now()) {
      return live.user;
    }
    const pending = await context.getSignedCookie(createAuthCookie("two_factor").name, secret);
    const verification = pending ? await internalAdapter.findVerificationValue(pending) : null;
    if (!verification || new Date(verification.expiresAt).getTime() <= Date.now()) {
      return null;
    }
    return await internalAdapter.findUserById(verification.value);
  } catch {
    return null;
  }
}

export function createPool(databaseUrl: string) {
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 5,
    idleTimeoutMillis: 5_000,
    connectionTimeoutMillis: 5_000,
  });
  // pg drops the broken idle client itself; without a listener the error would crash the process.
  pool.on("error", (error) => {
    console.error("Postgres idle connection failed.", error.message);
  });
  return pool;
}

/**
 * The one options object shared by the API, the owner script and the
 * migration generator, so the schema they each expect cannot drift.
 */
export function createAuthOptions(
  config: AuthConfig,
  database: BetterAuthOptions["database"],
  mode: AuthMode = "http",
) {
  return {
    baseURL: config.baseURL,
    secret: config.secret,
    trustedOrigins: config.trustedOrigins,
    database,
    telemetry: { enabled: false },
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      minPasswordLength: PASSWORD_MIN_LENGTH,
      maxPasswordLength: PASSWORD_MAX_LENGTH,
    },
    user: {
      additionalFields: {
        // Set only by the owner scripts and by registration; never by a client.
        role: { type: [...ACCOUNT_ROLES], required: true, input: false },
      },
    },
    verification: {
      // Invite tokens are stored as their SHA-256; Better Auth's own identifiers stay as they are.
      storeIdentifier: { default: "plain", overrides: { [INVITE_IDENTIFIER_PREFIX]: "hashed" } },
    },
    session: {
      // A day after sign-in, with no refresh. rememberMe: false gets a fixed day from Better Auth, not from here.
      expiresIn: 24 * 60 * 60,
      disableSessionRefresh: true,
      additionalFields: {
        // Set only when a sign-in is completed by a TOTP or backup code.
        twoFactorVerified: { type: "boolean", required: false, defaultValue: false, input: false },
      },
    },
    databaseHooks: {
      session: {
        create: {
          before: async (_session, context) => ({
            data: {
              // Outside an endpoint, context is undefined.
              twoFactorVerified:
                context != null &&
                SECOND_FACTOR_PATHS.has(context.path) &&
                !context.context.session,
            },
          }),
        },
      },
    },
    rateLimit: { enabled: true, storage: "database" },
    advanced: {
      useSecureCookies: config.baseURL.startsWith("https://"),
      disableOriginCheck: false,
      disableCSRFCheck: false,
      ipAddress: { ipAddressHeaders: ["x-forwarded-for"] },
    },
    hooks: {
      before: createAuthMiddleware(async (context) => {
        if (mode === "http" && !HTTP_AUTH_ROUTES.has(context.path)) {
          throw new APIError("NOT_FOUND");
        }
        if (SECOND_FACTOR_PATHS.has(context.path) && context.body?.trustDevice) {
          throw new APIError("BAD_REQUEST", { message: "Trusted devices are disabled." });
        }
        if (mode === "http" && SECOND_FACTOR_PATHS.has(context.path) && context.request) {
          codeStepUsers.set(context.request, await codeStepUser(context));
        }
      }),
    },
    plugins: [
      authEventsPlugin,
      twoFactor({
        issuer: TOTP_ISSUER,
        backupCodeOptions: { storeBackupCodes: "encrypted" },
        // Better Auth's default, set here because the sign-in form's lock message says 15 minutes.
        accountLockout: { durationSeconds: 15 * 60 },
      }),
      registration({ ownerEmail: config.ownerEmail }),
    ],
  } satisfies BetterAuthOptions;
}

export function createAuth(config: AuthConfig, database: BetterAuthOptions["database"], mode: AuthMode = "http") {
  const auth = betterAuth(createAuthOptions(config, database, mode));
  // Init failures surface on the first request; this only stops an unhandled rejection.
  auth.$context.catch((error: unknown) => {
    console.error("Sign-in failed to start.", error instanceof Error ? error.message : error);
  });
  return auth;
}

export type Auth = ReturnType<typeof createAuth>;
export type AuthContext = Awaited<Auth["$context"]>;
export type AuthAdapter = AuthContext["adapter"];
