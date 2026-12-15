import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint, formCsrfMiddleware } from "better-auth/api";
import * as z from "zod";
import {
  INVITE_TOKEN,
  REGISTER_CHECK_PATH,
  REGISTER_FINISH_PATH,
  REGISTER_PATHS,
  REGISTER_START_PATH,
  TOTP_CODE,
} from "./registrationContract.js";

export type RegistrationOptions = { ownerEmail: string };

const token = z.string().regex(INVITE_TOKEN);

// Skeleton: every step refuses until the server stream builds it.
const notBuilt = (_options: RegistrationOptions): never => {
  throw APIError.from("SERVICE_UNAVAILABLE", { code: "NOT_BUILT", message: "Registration isn't built yet." });
};

/**
 * Registration with an invite: check it, start the TOTP setup, then finish with the
 * password and a code. No session is read or made; the invite is the credential.
 */
export const registration = (options: RegistrationOptions) =>
  ({
    id: "registration",
    endpoints: {
      registerCheck: createAuthEndpoint(
        REGISTER_CHECK_PATH,
        { method: "POST", body: z.object({ token }), use: [formCsrfMiddleware] },
        async () => notBuilt(options),
      ),
      registerStart: createAuthEndpoint(
        REGISTER_START_PATH,
        { method: "POST", body: z.object({ token }), use: [formCsrfMiddleware] },
        async () => notBuilt(options),
      ),
      registerFinish: createAuthEndpoint(
        REGISTER_FINISH_PATH,
        {
          method: "POST",
          body: z.object({ token, password: z.string(), code: z.string().regex(TOTP_CODE) }),
          use: [formCsrfMiddleware],
        },
        async () => notBuilt(options),
      ),
    },
    rateLimit: [{ pathMatcher: (path: string) => REGISTER_PATHS.has(path), window: 60, max: 5 }],
  }) satisfies BetterAuthPlugin;
