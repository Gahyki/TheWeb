/**
 * Sign-in against the same-origin API, for any account: the password,
 * then a TOTP or backup code, then GET /api/me for the verdict. Signed in,
 * the account can sign out, set its name or delete itself. One instance per dialog.
 */

import {
  ACCOUNT_DELETE_PATH,
  ACCOUNT_NAME_PATH,
  type AccountRole,
  DELETE_CONFIRM,
  isAccountRole,
  type MenuItem,
} from "../../contract/registration.js";
import { checkNames, NAME_MESSAGES, type NameField, refusedName } from "./names.js";
import { oneAtATime, post, type Reply, request, type Send, tooMany } from "./requests.js";

/** Who is signed in; a name is "" until the account sets it. */
type Account = {
  email: string;
  role: AccountRole;
  firstName: string;
  lastName: string;
  menu: readonly MenuItem[];
};

export type SignInState =
  | { step: "password"; error?: string; invalid?: "email" | "password"; notice?: string }
  | { step: "code"; error?: string; invalid?: "code" }
  // `confirm`: the word typed to delete the account, which only the landing's Settings checks.
  | ({ step: "signedIn"; error?: string; invalid?: NameField | "confirm"; notice?: string } & Account);

export type SignedInState = Extract<SignInState, { step: "signedIn" }>;

export type SignIn = {
  readonly state: SignInState;
  /** Resolves to the signed-in state if a session is already allowed in, else null; dropped once a step starts. */
  check(signal?: AbortSignal): Promise<SignInState | null>;
  signIn(email: string, password: string): Promise<SignInState>;
  verify(code: string): Promise<SignInState>;
  signOut(): Promise<SignInState>;
  /** Sets both names, which the server stores normalized. */
  saveName(first: string, last: string): Promise<SignInState>;
  /** Deletes the signed-in member or premium account, and so its session. */
  deleteAccount(): Promise<SignInState>;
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
  SAVED: "Saved.",
  SAVE_FAILED: "Saving failed. Try again.",
  ACCOUNT_DELETED: "Account deleted.",
  DELETE_FAILED: "Deleting the account failed. Try again.",
  OWNER_CANNOT_DELETE: "The owner account can't be deleted here.",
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
type Fields = {
  twoFactorRedirect: boolean;
  email: string | null;
  role: AccountRole | null;
  firstName: string;
  lastName: string;
  menu: MenuItem[];
  /** The name field a VALIDATION_ERROR refused. */
  refusedName: NameField | null;
};

/** A path on this host: one "/", then no "/" or "\", and no space or control character, which a URL may drop. */
const HOST_PATH = /^\/(?![/\\])[^\s\p{Cc}]*$/u;

/** Another app on its own host, as contract/app.json allows: https on one gahyki.com label but app and www, with no user, port, query or fragment. */
const OTHER_APP = /^https:\/\/(?!(?:app|www)\.)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.gahyki\.com(?:\/[A-Za-z0-9._~-]*)*$/;

/** /api/me's menu items with a label, a description and a link to a path on this host or to another app. */
const menuOf = (value: unknown): MenuItem[] =>
  (Array.isArray(value) ? value : []).flatMap((item: Partial<Record<keyof MenuItem, unknown>> | null) =>
    typeof item?.label === "string" &&
    typeof item.description === "string" &&
    typeof item.href === "string" &&
    (HOST_PATH.test(item.href) || OTHER_APP.test(item.href))
      ? [{ href: item.href, label: item.label, description: item.description }]
      : [],
  );

// An API from before names, or a name still unset, signs in with "".
const nameOf = (value: unknown) => (typeof value === "string" ? value : "");

const pick = (fields: Record<string, unknown>): Fields => ({
  twoFactorRedirect: fields.twoFactorRedirect === true,
  email: typeof fields.email === "string" ? fields.email : null,
  role: isAccountRole(fields.role) ? fields.role : null,
  firstName: nameOf(fields.firstName),
  lastName: nameOf(fields.lastName),
  menu: menuOf(fields.menu),
  refusedName: refusedName(fields.message),
});

/** The signed-in state of `account`, without its messages. */
export const signedInAs = ({ email, role, firstName, lastName, menu }: Account): SignedInState => ({
  step: "signedIn",
  email,
  role,
  firstName,
  lastName,
  menu,
});

/** /api/me's 200: who is signed in, or null without an email and a known role. */
function signedIn(reply: Reply<Fields> | null): SignInState | null {
  return reply?.status === 200 && reply.email !== null && reply.role !== null
    ? signedInAs({ ...reply, email: reply.email, role: reply.role })
    : null;
}

/** An account route's answer when its session is gone: the form, as after Sign out. */
const sessionEnded = (): SignInState => ({ step: "password", notice: MESSAGES.SIGNED_OUT });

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
      from("signedIn", async (current) => {
        touched = true;
        const reply = await postJson("/api/auth/sign-out", {});
        return reply?.status === 200
          ? { step: "password", notice: MESSAGES.SIGNED_OUT }
          : { ...signedInAs(current), error: MESSAGES.SIGN_OUT_FAILED };
      }),

    saveName: (first, last) =>
      from("signedIn", async (current) => {
        const account = signedInAs(current);
        const checked = checkNames(first, last);
        if (!("names" in checked)) {
          return { ...account, ...checked };
        }
        const { names } = checked;
        touched = true;
        const reply = await postJson(`/api/auth${ACCOUNT_NAME_PATH}`, names);
        if (reply?.status === 200) {
          // The server's normalized names; a name is never empty, so "" means the reply left it out.
          return {
            ...account,
            firstName: reply.firstName || names.firstName,
            lastName: reply.lastName || names.lastName,
            notice: MESSAGES.SAVED,
          };
        }
        if (reply?.key === "401 signed_out") {
          return sessionEnded();
        }
        if (reply?.status === 429) {
          return { ...account, error: tooMany(reply.retryAfter) };
        }
        if (reply?.key === "400 VALIDATION_ERROR" && reply.refusedName) {
          return { ...account, error: NAME_MESSAGES.CHARACTERS, invalid: reply.refusedName };
        }
        return { ...account, error: MESSAGES.SAVE_FAILED };
      }),

    deleteAccount: () =>
      from("signedIn", async (current) => {
        touched = true;
        const reply = await postJson(`/api/auth${ACCOUNT_DELETE_PATH}`, { confirm: DELETE_CONFIRM });
        if (reply?.status === 200) {
          return { step: "password", notice: MESSAGES.ACCOUNT_DELETED };
        }
        // Also what a retry after a lost 200 gets.
        if (reply?.key === "401 signed_out") {
          return sessionEnded();
        }
        if (reply?.status === 429) {
          return { ...signedInAs(current), error: tooMany(reply.retryAfter) };
        }
        return {
          ...signedInAs(current),
          error: reply?.key === "403 OWNER_CANNOT_DELETE" ? MESSAGES.OWNER_CANNOT_DELETE : MESSAGES.DELETE_FAILED,
        };
      }),
  };
}
