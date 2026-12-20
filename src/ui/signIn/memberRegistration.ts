/**
 * Registration with an invite against the same-origin API: check the invite, start the
 * TOTP setup with the names, then finish with them, the password and a code. One instance per invite link opened.
 */

import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  REGISTER_CHECK_PATH,
  REGISTER_ERRORS,
  REGISTER_FINISH_PATH,
  REGISTER_START_PATH,
  type RegisterErrorCode,
  setupKeyOf,
  TOTP_CODE,
} from "../../contract/registration.js";
import { checkNames, NAME_MESSAGES, type NameField, type Names, refusedName } from "./names.js";
import { oneAtATime, post, type Reply, type Send, tooMany } from "./requests.js";

export type RegistrationState =
  // `failed`: the dialog's mark for a check sent again after one failed.
  | { step: "checking"; error?: string; failed?: true }
  // `email`: the Sign in's, when the account may exist.
  | { step: "ended"; error: string; email?: string }
  | { step: "password"; email: string; error?: string; invalid?: NameField | "password" | "repeat" }
  | { step: "code"; email: string; totpURI: string; setupKey: string; error?: string; invalid?: "code" }
  | { step: "done"; email: string; backupCodes: string[] };

export type MemberRegistration = {
  readonly state: RegistrationState;
  /** The request out, if any, which answers with the next state; a dialog opened again shows it. */
  readonly pending: Promise<RegistrationState> | null;
  /** The names a start out sent, or a started setup holds; a dialog opened again shows them, so a refusal marks them. */
  readonly names: Readonly<Names> | null;
  check(signal?: AbortSignal): Promise<RegistrationState>;
  /** Checks the names and the password, then starts the setup with the names; finish sends both. */
  setPassword(password: string, repeat: string, firstName: string, lastName: string): Promise<RegistrationState>;
  confirm(code: string): Promise<RegistrationState>;
};

const said = (code: RegisterErrorCode) => REGISTER_ERRORS[code].message;

export const REGISTER_MESSAGES = {
  UNAVAILABLE: "Registration is unavailable.",
  PASSWORD_LENGTH: `Use ${PASSWORD_MIN_LENGTH} to ${PASSWORD_MAX_LENGTH} characters.`,
  PASSWORD_CHARACTERS: "Leave out tabs and other control characters.",
  PASSWORDS_DIFFER: "The passwords don't match.",
  CODE_SHAPE: "Enter the 6-digit code from the app.",
  INVALID_INVITE: said("INVALID_INVITE"),
  ALREADY_REGISTERED: said("ALREADY_REGISTERED"),
  INVITE_BUSY: said("INVITE_BUSY"),
  SETUP_NOT_STARTED: said("SETUP_NOT_STARTED"),
  WRONG_CODE: said("INVALID_SETUP_CODE"),
  TOO_MANY_CODES: said("TOO_MANY_SETUP_CODES"),
  DAMAGED_LINK: "This invite link is damaged. Open the whole link again, exactly as it was sent, or ask for a new invite.",
  FAILED: "Registration failed. Try again. If it fails again, open the invite link again.",
  MAYBE_REGISTERED:
    "Your last try may have created your account. Try signing in. " +
    "Its backup codes weren't shown: to get new ones, delete the account in Settings, then ask for a new invite.",
} as const;

/** The backend's rule for a new password: no C0 or C1 control, no unpaired surrogate and no U+FFFD. */
export function acceptableNewPassword(password: string) {
  for (let i = 0; i < password.length; i++) {
    const unit = password.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = password.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        return false;
      }
      i++;
    } else if ((unit >= 0xdc00 && unit <= 0xdfff) || unit < 0x20 || (unit >= 0x7f && unit <= 0x9f) || unit === 0xfffd) {
      return false;
    }
  }
  return true;
}

/** The answers that end the invite, at any step: what each says. */
const ENDINGS: Readonly<Record<string, string>> = {
  "401 INVALID_INVITE": REGISTER_MESSAGES.INVALID_INVITE,
  "409 ALREADY_REGISTERED": REGISTER_MESSAGES.ALREADY_REGISTERED,
  "403 TOO_MANY_SETUP_CODES": REGISTER_MESSAGES.TOO_MANY_CODES,
};

const API = "/api/auth";

const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);

/** Only what the flow reads from a reply. */
type Fields = { email: string | null; totpURI: string | null; backupCodes: string[]; refusedName: NameField | null };

const pick = ({ email, totpURI, backupCodes, message }: Record<string, unknown>): Fields => ({
  email: text(email),
  totpURI: text(totpURI),
  backupCodes: Array.isArray(backupCodes) ? backupCodes.filter((code): code is string => typeof code === "string") : [],
  refusedName: refusedName(message),
});

/** The name field a VALIDATION_ERROR refused, if any. */
const nameRefusal = (reply: Reply<Fields> | null) => (reply?.key === "400 VALIDATION_ERROR" ? reply.refusedName : null);

/** `token` null: the link's invite was damaged, so the flow starts ended and sends nothing. */
export function createMemberRegistration(
  token: string | null,
  send: Send = (url, init) => fetch(url, init),
): MemberRegistration {
  let state: RegistrationState =
    token === null ? { step: "ended", error: REGISTER_MESSAGES.DAMAGED_LINK } : { step: "checking" };
  let invite = token;
  // Sent only to finish; set by a started setup.
  let password: string | null = null;
  // Sent to start, then again to finish; set while start is out.
  let names: Names | null = null;
  // A finish with no answer, or a fault other than a rolled-back write, may have made the account.
  let finishUnanswered = false;

  const { from, pending } = oneAtATime(
    () => state,
    (next) => {
      state = next;
      if (next.step === "done" || next.step === "ended") {
        invite = null;
        password = null;
        names = null;
      }
    },
  );

  const postToken = (path: string, body: object, signal?: AbortSignal) =>
    post(send, `${API}${path}`, { token: invite, ...body }, pick, signal);

  /** An answer every step reads the same way, or null for the step's own. */
  const common = (reply: Reply<Fields> | null): { ended: string } | { error: string } | null => {
    const ending = reply && ENDINGS[reply.key];
    if (ending) {
      return { ended: ending };
    }
    if (reply?.status === 429) {
      return { error: tooMany(reply.retryAfter) };
    }
    if (reply?.key === "409 INVITE_BUSY") {
      return { error: REGISTER_MESSAGES.INVITE_BUSY };
    }
    return null;
  };

  return {
    get state() {
      return state;
    },

    get pending() {
      return pending();
    },

    get names() {
      return names;
    },

    check: (signal) =>
      from("checking", async (current) => {
        const reply = await postToken(REGISTER_CHECK_PATH, {}, signal);
        if (signal?.aborted) {
          return current;
        }
        const email = reply?.status === 200 ? reply.email : null;
        if (email !== null) {
          return { step: "password", email };
        }
        const answer = common(reply);
        if (answer && "ended" in answer) {
          return { step: "ended", error: answer.ended };
        }
        return { step: "checking", error: answer?.error ?? REGISTER_MESSAGES.UNAVAILABLE };
      }),

    setPassword: (typed, repeat, first, last) =>
      from("password", async ({ email }) => {
        // In the form's order: the names come above the password.
        const checked = checkNames(first, last);
        if (!("names" in checked)) {
          return { step: "password", email, ...checked };
        }
        if (typed.length < PASSWORD_MIN_LENGTH || typed.length > PASSWORD_MAX_LENGTH) {
          return { step: "password", email, error: REGISTER_MESSAGES.PASSWORD_LENGTH, invalid: "password" };
        }
        // The server refuses these in a new password, and a retry would send the same one.
        if (!acceptableNewPassword(typed)) {
          return { step: "password", email, error: REGISTER_MESSAGES.PASSWORD_CHARACTERS, invalid: "password" };
        }
        if (typed !== repeat) {
          return { step: "password", email, error: REGISTER_MESSAGES.PASSWORDS_DIFFER, invalid: "repeat" };
        }
        names = checked.names;
        const reply = await postToken(REGISTER_START_PATH, checked.names);
        const totpURI = reply?.status === 200 ? reply.totpURI : null;
        const setupKey = totpURI?.startsWith("otpauth://totp/") ? setupKeyOf(totpURI) : null;
        if (totpURI !== null && setupKey) {
          password = typed;
          return { step: "code", email, totpURI, setupKey };
        }
        names = null;
        const answer = common(reply);
        if (answer && "ended" in answer) {
          return { step: "ended", error: answer.ended };
        }
        const refused = nameRefusal(reply);
        if (refused) {
          return { step: "password", email, error: NAME_MESSAGES.CHARACTERS, invalid: refused };
        }
        return { step: "password", email, error: answer?.error ?? REGISTER_MESSAGES.UNAVAILABLE };
      }),

    confirm: (typed) =>
      from("code", async (current) => {
        const { email } = current;
        // Authenticator apps often show "123 456"; the server wants the digits alone.
        const code = typed.replace(/\s/g, "");
        if (!TOTP_CODE.test(code)) {
          return { ...current, error: REGISTER_MESSAGES.CODE_SHAPE, invalid: "code" };
        }
        const reply = await postToken(REGISTER_FINISH_PATH, { password, code, ...names });
        if (reply?.status === 200) {
          // The account exists now, so this is done even if the reply is odd.
          return { step: "done", email: reply.email ?? email, backupCodes: reply.backupCodes };
        }
        const { totpURI, setupKey } = current;
        const maybeMade = finishUnanswered;
        finishUnanswered ||= reply === null || (reply.status >= 500 && reply.key !== "500 REGISTRATION_FAILED");
        const answer = common(reply);
        if (answer && "ended" in answer) {
          return maybeMade && reply?.key === "401 INVALID_INVITE"
            ? { step: "ended", error: REGISTER_MESSAGES.MAYBE_REGISTERED, email }
            : { step: "ended", error: answer.ended };
        }
        if (answer) {
          return { step: "code", email, totpURI, setupKey, error: answer.error };
        }
        // Start took the same names, so only a rule changed in between refuses them here.
        const refused = nameRefusal(reply);
        if (refused) {
          password = null;
          names = null;
          return { step: "password", email, error: NAME_MESSAGES.CHARACTERS, invalid: refused };
        }
        switch (reply?.key) {
          case "401 INVALID_SETUP_CODE":
            return { step: "code", email, totpURI, setupKey, error: REGISTER_MESSAGES.WRONG_CODE, invalid: "code" };
          case "400 PASSWORD_TOO_SHORT":
          case "400 PASSWORD_TOO_LONG":
            password = null;
            names = null;
            return { step: "password", email, error: REGISTER_MESSAGES.PASSWORD_LENGTH, invalid: "password" };
          case "400 SETUP_NOT_STARTED":
            password = null;
            names = null;
            return { step: "password", email, error: REGISTER_MESSAGES.SETUP_NOT_STARTED };
          // Rolled back, so a retry can work; after a secret change, only a new start does.
          case "500 REGISTRATION_FAILED":
            return { step: "code", email, totpURI, setupKey, error: REGISTER_MESSAGES.FAILED };
          default:
            return { step: "code", email, totpURI, setupKey, error: REGISTER_MESSAGES.UNAVAILABLE };
        }
      }),
  };
}
