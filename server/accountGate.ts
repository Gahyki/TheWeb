import type { IncomingHttpHeaders } from "node:http";
import type { RequestHandler } from "express";
import { fromNodeHeaders } from "better-auth/node";
import { type Auth, hasAuthCookie, roleOf } from "./betterAuth.js";
import type { AccountRole } from "./registrationContract.js";

export type Account = { id: string; email: string; role: AccountRole };

export type Refusal = "signed_out" | "not_allowed" | "two_factor_required" | "unavailable" | "not_configured";

/**
 * The account check that /api/me and the app host's gate share: a live session for the owner, a premium
 * account or a member whose sign-in was completed with a TOTP or backup code. Without `auth` (sign-in is not
 * configured) every request is refused.
 */
export async function checkAccount(
  auth: Auth | undefined,
  ownerEmail: string | undefined,
  headers: IncomingHttpHeaders,
): Promise<{ account: Account } | { refused: Refusal }> {
  if (!auth || !ownerEmail) {
    return { refused: "not_configured" };
  }

  let result: Awaited<ReturnType<Auth["api"]["getSession"]>> = null;
  try {
    // Without the cookie there is nothing to look up, so the database stays asleep.
    if (hasAuthCookie(auth.options, headers.cookie, "session_token")) {
      result = await auth.api.getSession({
        headers: fromNodeHeaders(headers),
        query: { disableCookieCache: true },
      });
    }
  } catch (error) {
    console.error("Session check failed.", error instanceof Error ? error.message : error);
    return { refused: "unavailable" };
  }

  if (!result) {
    return { refused: "signed_out" };
  }
  const role = roleOf(result.user, ownerEmail);
  if (!role) {
    console.warn("Sign-in refused: account not allowed.", result.user.id);
    return { refused: "not_allowed" };
  }
  if (result.user.twoFactorEnabled !== true || result.session.twoFactorVerified !== true) {
    return { refused: "two_factor_required" };
  }
  return { account: { id: result.user.id, email: result.user.email, role } };
}

const REFUSALS: Record<Refusal, { status: number; error: string }> = {
  not_configured: { status: 503, error: "Sign-in is not configured." },
  unavailable: { status: 503, error: "Sign-in is temporarily unavailable." },
  signed_out: { status: 401, error: "Sign in to continue." },
  not_allowed: { status: 403, error: "This account is not allowed here." },
  two_factor_required: { status: 403, error: "Two-factor sign-in is required." },
};

/** checkAccount as JSON middleware: refusals answer `{ error, code }`, and an allowed request gets `response.locals.account`. */
export function createRequireAccount(getAuth: () => Auth | undefined, ownerEmail: string | undefined): RequestHandler {
  return async (request, response, next) => {
    const checked = await checkAccount(getAuth(), ownerEmail, request.headers);
    if ("refused" in checked) {
      const { status, error } = REFUSALS[checked.refused];
      response.status(status).json({ error, code: checked.refused });
      return;
    }
    response.locals.account = checked.account;
    next();
  };
}
