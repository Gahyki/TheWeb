// What the registration routes, the owner scripts and the /sign-in page share; contract/registration.json holds the same values for the backend. No imports: the page bundles this file.

/** Every account's role, lowest first, as the backend ranks them. The owner scripts make the one owner; invites make the rest. */
export const ACCOUNT_ROLES = ["member", "premium", "owner"] as const;
export type AccountRole = (typeof ACCOUNT_ROLES)[number];

/** The roles an invite can give: never the owner's. */
export type InviteRole = Exclude<AccountRole, "owner">;
export const INVITE_ROLES: readonly InviteRole[] = ["member", "premium"];

export const isAccountRole = (value: unknown): value is AccountRole => ACCOUNT_ROLES.some((role) => role === value);
export const isInviteRole = (value: unknown): value is InviteRole => INVITE_ROLES.some((role) => role === value);

/** How the pages name each role. */
export const ROLE_LABELS: Readonly<Record<AccountRole, string>> = { owner: "Owner", premium: "Premium", member: "Member" };

/** An item of the account's menu: an app it may open, which the app host's landing shows as a card with its title and one line. `href` is a path on the app host or another app's https address on its own gahyki.com host. */
export type MenuItem = { href: string; label: string; description: string };

/** GET /api/me's 200 body; `menu` is the pages in contract/app.json that the role may open, and a name is null until the account sets it. */
export type MeResponse = { email: string; role: AccountRole; firstName: string | null; lastName: string | null; menu: MenuItem[] };

/** The most characters a first or last name may have, as the contact form's name. Registration asks for both, and Settings changes them. */
export const NAME_MAX_LENGTH = 100;

/** The signed-in account's own routes, under /api/auth, POST with a JSON body. */
export const ACCOUNT_NAME_PATH = "/account/name";
export const ACCOUNT_DELETE_PATH = "/account/delete";

/** What Settings asks the account to type before it is deleted, and the delete route's `confirm`. */
export const DELETE_CONFIRM = "delete";

/** Whether an account of this role may delete itself: every role an invite gives, never the owner. */
export const canDeleteSelf = (role: AccountRole) => isInviteRole(role);

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;

export const INVITE_DAYS = 7;
export const INVITE_TTL_MS = INVITE_DAYS * 24 * 60 * 60 * 1000;
/** Wrong codes an invite allows; the last of them ends it. */
export const INVITE_WRONG_CODES = 5;
export const INVITE_TOKEN = /^[A-Za-z0-9]{32}$/;
export const TOTP_CODE = /^\d{6}$/;

/** Paths under /api/auth, all POST with a JSON body. */
export const REGISTER_CHECK_PATH = "/register/check";
export const REGISTER_START_PATH = "/register/start";
export const REGISTER_FINISH_PATH = "/register/finish";
export const REGISTER_PATHS: ReadonlySet<string> = new Set([REGISTER_CHECK_PATH, REGISTER_START_PATH, REGISTER_FINISH_PATH]);

export type RegisterCheckResponse = { email: string };
export type RegisterStartResponse = { totpURI: string };
export type RegisterFinishResponse = { email: string; role: InviteRole; backupCodes: string[] };

/** Registration's own refusals: the body is `{ code, message }` with this status. */
export const REGISTER_ERRORS = {
  INVALID_INVITE: {
    status: 401,
    message: "This invite isn't valid. It may have expired, been used or been cancelled. If you haven't registered, ask for a new invite.",
  },
  // The Kotlin backend answers INVALID_INVITE instead; kept for a tab with this page open across a rollback.
  ALREADY_REGISTERED: { status: 409, message: "An account already exists for this email." },
  INVITE_BUSY: { status: 409, message: "This invite is busy in another tab. Try again." },
  SETUP_NOT_STARTED: { status: 400, message: "Start the setup again." },
  INVALID_SETUP_CODE: { status: 401, message: "Wrong code." },
  TOO_MANY_SETUP_CODES: { status: 403, message: "Too many wrong codes. This invite has ended. Ask for a new invite." },
} as const;

export type RegisterErrorCode = keyof typeof REGISTER_ERRORS;

/** The fragment key of an invite link. A fragment never reaches the server, its logs or a Referer. */
export const INVITE_FRAGMENT = "invite";

/** The link the owner sends: the registration page at /sign-in, with the token in the fragment. */
export function inviteLink(baseURL: string, token: string) {
  return `${new URL(baseURL).origin}/sign-in#${INVITE_FRAGMENT}=${token}`;
}

/** The token in a location.hash such as "#invite=…", or null. */
export function readInviteFragment(hash: string) {
  const token = new URLSearchParams(hash.replace(/^#/, "")).get(INVITE_FRAGMENT);
  return token !== null && INVITE_TOKEN.test(token) ? token : null;
}

/** Every authenticator entry's issuer: the entry is named "Gahyki:" and the account's email. */
export const TOTP_ISSUER = "Gahyki";

/** The base32 setup key in an otpauth:// URI, for typing into an app by hand. */
export function setupKeyOf(totpURI: string) {
  try {
    return new URL(totpURI).searchParams.get("secret");
  } catch {
    return null;
  }
}
