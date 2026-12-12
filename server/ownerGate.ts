import type { RequestHandler } from "express";
import { fromNodeHeaders } from "better-auth/node";
import { type Auth, hasAuthCookie } from "./betterAuth.js";

export type Owner = { id: string; email: string };

/**
 * Owner-only gate: a live session for the owner's account whose sign-in was
 * completed with a TOTP or backup code. `getAuth` returns undefined when
 * sign-in is not configured, and then every request is refused.
 */
export function createRequireOwner(getAuth: () => Auth | undefined, ownerEmail: string | undefined): RequestHandler {
  return async (request, response, next) => {
    const auth = getAuth();
    if (!auth || !ownerEmail) {
      response.status(503).json({ error: "Sign-in is not configured.", code: "not_configured" });
      return;
    }

    let result: Awaited<ReturnType<Auth["api"]["getSession"]>> = null;
    try {
      // Without the cookie there is nothing to look up, so the database stays asleep.
      if (hasAuthCookie(auth.options, request.headers.cookie, "session_token")) {
        result = await auth.api.getSession({
          headers: fromNodeHeaders(request.headers),
          query: { disableCookieCache: true, disableRefresh: true },
        });
      }
    } catch (error) {
      console.error("Session check failed.", error instanceof Error ? error.message : error);
      response.status(503).json({ error: "Sign-in is temporarily unavailable.", code: "unavailable" });
      return;
    }

    if (!result) {
      response.status(401).json({ error: "Sign in to continue.", code: "signed_out" });
      return;
    }
    if (result.user.email !== ownerEmail) {
      console.warn("Sign-in refused: not the owner account.", result.user.id);
      response.status(403).json({ error: "This account is not allowed here.", code: "not_allowed" });
      return;
    }
    if (result.user.twoFactorEnabled !== true || result.session.twoFactorVerified !== true) {
      response.status(403).json({ error: "Two-factor sign-in is required.", code: "two_factor_required" });
      return;
    }

    const owner: Owner = { id: result.user.id, email: result.user.email };
    response.locals.owner = owner;
    next();
  };
}
