import { betterAuth, type BetterAuthOptions } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { twoFactor } from "better-auth/plugins/two-factor";
import { Pool } from "pg";
import type { AuthConfig } from "./authConfig.js";

/** Endpoints the browser may call. Enrollment and account changes are script-only. */
export const HTTP_AUTH_PATHS: ReadonlySet<string> = new Set([
  "/sign-in/email",
  "/sign-out",
  "/get-session",
  "/two-factor/verify-totp",
  "/two-factor/verify-backup-code",
]);

const SECOND_FACTOR_PATHS: ReadonlySet<string> = new Set([
  "/two-factor/verify-totp",
  "/two-factor/verify-backup-code",
]);

export type AuthMode = "http" | "script";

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
    appName: config.issuer,
    baseURL: config.baseURL,
    secret: config.secret,
    trustedOrigins: config.trustedOrigins,
    database,
    telemetry: { enabled: false },
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      minPasswordLength: 12,
    },
    session: {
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
              twoFactorVerified:
                context !== null &&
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
        if (mode === "http" && !HTTP_AUTH_PATHS.has(context.path)) {
          throw new APIError("NOT_FOUND");
        }
        if (SECOND_FACTOR_PATHS.has(context.path) && context.body?.trustDevice) {
          throw new APIError("BAD_REQUEST", { message: "Trusted devices are disabled." });
        }
      }),
    },
    plugins: [
      twoFactor({
        issuer: config.issuer,
        backupCodeOptions: { storeBackupCodes: "encrypted" },
      }),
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
