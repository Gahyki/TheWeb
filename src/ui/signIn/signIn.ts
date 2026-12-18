/**
 * Sign-in against the same-origin API, for any account: the password,
 * then a TOTP or backup code, then GET /api/me for the verdict. One instance per dialog.
 */

import { type AccountRole, isAccountRole, type MenuItem } from "../../contract/registration.js";
import { oneAtATime, post, type Reply, request, type Send, tooMany } from "./requests.js";

export type SignInState =
  | { step: "password"; error?: string; invalid?: "email" | "password"; notice?: string }
  | { step: "code"; error?: string; invalid?: "code" }
  | { step: "signedIn"; email: string; role: AccountRole; menu: readonly MenuItem[]; error?: string };

export type SignIn = {
  readonly state: SignInState;
  /** Resolves to the signed-in state if a session is already allowed in, else null; dropped once a step starts. */
  check(signal?: AbortSignal): Promise<SignInState | null>;
  signIn(email: string, password: string): Promise<SignInState>;
  verify(code: string): Promise<SignInState>;
  signOut(): Promise<SignInState>;
};

export const MESSAGES = {
  UNAVAILABLE: "Sign-in is unavailable.",
  WRONG_PASSWORD: "Wrong email or password.",
  INVALID_EMAIL: "Enter a valid email address.",
  CODE_SHAPE: "Enter the 6-digit code, or a backup code with its hyphen.",
  // A code works once, so the one still showing right after registering or signing in is refused too.
  WRONG_CODE: "Wrong code, or one already used: wait for the next code.",
  WRONG_BACKUP_CODE: "Wrong code, or one already used.",
  CODE_STEP_ENDED: "That sign-in ended. Allow cookies if they're off, and sign in again.",
  TOO_MANY_CODES: "Too many wrong codes. Sign in again.",
  LOCKED: "Too many wrong codes. Sign-in is locked for up to 15 minutes.",
  SESSION_LOST: "Sign-in didn't stick. Allow cookies and try again.",
  CODE_ACCEPTED: "The code was accepted, but sign-in couldn't be confirmed. Reload to check.",
  TWO_FACTOR_NOT_SET_UP: "Two-factor sign-in isn't set up for this account.",
  NOT_ALLOWED: "This account is not allowed here.",
  SIGNED_IN: "Signed in.",
  SIGNED_OUT: "Signed out.",
  SIGN_OUT_FAILED: "Sign-out failed. Try again.",
  CHECKING: "Checking sign-in…",
} as const;

const TOTP = /^\d{6}$/;
// Matched exactly by the server, so case and the hyphen are kept.
const BACKUP_CODE = /^[A-Za-z0-9]{5}-[A-Za-z0-9]{5}$/;

/** /api/me's refusals, by "status code". */
const ME_REFUSALS: Readonly<Record<string, string>> = {
  "401 signed_out": MESSAGES.SESSION_LOST,
  "403 two_factor_required": MESSAGES.TWO_FACTOR_NOT_SET_UP,
  "403 not_allowed": MESSAGES.NOT_ALLOWED,
};

/** Only what the flow reads from a reply: never the session token or the user. */
type Fields = { twoFactorRedirect: boolean; email: string | null; role: AccountRole | null; menu: MenuItem[] };

/** A path on this host: one "/", then no "/" or "\", and no space or control character, which a URL may drop. */
const HOST_PATH = /^\/(?![/\\])[^\s\p{Cc}]*$/u;

/** /api/me's menu items with a label, a description and a link to a path on this host. */
const menuOf = (value: unknown): MenuItem[] =>
  (Array.isArray(value) ? value : []).flatMap((item: Partial<Record<keyof MenuItem, unknown>> | null) =>
    typeof item?.label === "string" &&
    typeof item.description === "string" &&
    typeof item.href === "string" &&
    HOST_PATH.test(item.href)
      ? [{ href: item.href, label: item.label, description: item.description }]
      : [],
  );

const pick = (fields: Record<string, unknown>): Fields => ({
  twoFactorRedirect: fields.twoFactorRedirect === true,
  email: typeof fields.email === "string" ? fields.email : null,
  role: isAccountRole(fields.role) ? fields.role : null,
  menu: menuOf(fields.menu),
});

/** /api/me's 200: who is signed in, or null without an email and a known role. */
function signedIn(reply: Reply<Fields> | null): SignInState | null {
  return reply?.status === 200 && reply.email !== null && reply.role !== null
    ? { step: "signedIn", email: reply.email, role: reply.role, menu: reply.menu }
    : null;
}

export function createSignIn(send: Send = (url, init) => fetch(url, init)): SignIn {
  let state: SignInState = { step: "password" };
  let touched = false;
  const { from } = oneAtATime(
    () => state,
    (next) => {
      state = next;
    },
  );
  const call = (url: string, init: RequestInit) => request(send, url, init, pick);
  const postJson = (url: string, body: object) => post(send, url, body, pick);

  /** Asks twice before giving up with `unconfirmed`: the session is already live. */
  const verdict = async (unconfirmed: string): Promise<SignInState> => {
    for (let tries = 0; tries < 2; tries++) {
      const reply = await call("/api/me", {});
      const found = signedIn(reply);
      if (found) {
        return found;
      }
      const refusal = reply && ME_REFUSALS[reply.key];
      if (refusal) {
        return { step: "password", error: refusal };
      }
    }
    return { step: "password", error: unconfirmed };
  };

  return {
    get state() {
      return state;
    },

    async check(signal) {
      if (touched || state.step !== "password") {
        return null;
      }
      const found = signedIn(await call("/api/me", { signal }));
      if (signal?.aborted || touched || found === null) {
        return null;
      }
      state = found;
      return state;
    },

    signIn: (email, password) =>
      from("password", async () => {
        touched = true;
        const reply = await postJson("/api/auth/sign-in/email", { email: email.trim(), password });
        if (reply?.status === 200) {
          return reply.twoFactorRedirect ? { step: "code" } : await verdict(MESSAGES.UNAVAILABLE);
        }
        if (reply?.status === 429) {
          return { step: "password", error: tooMany(reply.retryAfter) };
        }
        switch (reply?.key) {
          case "401 INVALID_EMAIL_OR_PASSWORD":
          // Over 128 characters, or the API's 10 kB body cap: no account's password can be that long.
          case "400 PASSWORD_TOO_LONG":
          case "413 ":
            return { step: "password", error: MESSAGES.WRONG_PASSWORD, invalid: "password" };
          case "400 INVALID_EMAIL":
            return { step: "password", error: MESSAGES.INVALID_EMAIL, invalid: "email" };
          default:
            return { step: "password", error: MESSAGES.UNAVAILABLE };
        }
      }),

    verify: (code) =>
      from("code", async () => {
        // Authenticator apps often show "123 456"; the server wants the digits alone.
        const digits = code.replace(/\s/g, "");
        const trimmed = code.trim();
        const attempt = TOTP.test(digits)
          ? { url: "/api/auth/two-factor/verify-totp", code: digits }
          : BACKUP_CODE.test(trimmed)
            ? { url: "/api/auth/two-factor/verify-backup-code", code: trimmed }
            : null;
        if (attempt === null) {
          return { step: "code", error: MESSAGES.CODE_SHAPE, invalid: "code" };
        }
        const reply = await postJson(attempt.url, { code: attempt.code });
        if (reply?.status === 200) {
          return verdict(MESSAGES.CODE_ACCEPTED);
        }
        // The 15-minute lockout outlasts the 10-minute code step; the rate limiter's 429 doesn't.
        if (reply?.key === "429 ACCOUNT_TEMPORARILY_LOCKED") {
          return { step: "password", error: MESSAGES.LOCKED };
        }
        if (reply?.status === 429) {
          return { step: "code", error: tooMany(reply.retryAfter) };
        }
        switch (reply?.key) {
          case "401 INVALID_CODE":
            return { step: "code", error: MESSAGES.WRONG_CODE, invalid: "code" };
          case "401 INVALID_BACKUP_CODE":
            return { step: "code", error: MESSAGES.WRONG_BACKUP_CODE, invalid: "code" };
          // A missing cookie, or a used or expired code step.
          case "401 INVALID_TWO_FACTOR_COOKIE":
            return { step: "password", error: MESSAGES.CODE_STEP_ENDED };
          case "400 TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE":
            return { step: "password", error: MESSAGES.TOO_MANY_CODES };
          default:
            return { step: "code", error: MESSAGES.UNAVAILABLE };
        }
      }),

    signOut: () =>
      from("signedIn", async ({ email, role, menu }) => {
        touched = true;
        const reply = await postJson("/api/auth/sign-out", {});
        return reply?.status === 200
          ? { step: "password", notice: MESSAGES.SIGNED_OUT }
          : { step: "signedIn", email, role, menu, error: MESSAGES.SIGN_OUT_FAILED };
      }),
  };
}
