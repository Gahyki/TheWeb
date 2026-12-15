/**
 * Registration with an invite against the same-origin API: check the invite, start the
 * TOTP setup, then finish with the password and a code. One instance per dialog.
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
} from "../../../server/registrationContract.js";
import { type Send, tooMany } from "./ownerSignIn.js";

export type RegistrationState =
  // `failed`: the dialog's mark for a check sent again after one failed.
  | { step: "checking"; error?: string; failed?: true }
  | { step: "ended"; error: string }
  | { step: "password"; email: string; error?: string; invalid?: "password" | "repeat" }
  | { step: "code"; email: string; totpURI: string; setupKey: string; error?: string; invalid?: "code" }
  | { step: "done"; email: string; backupCodes: string[] };

export type MemberRegistration = {
  readonly state: RegistrationState;
  check(signal?: AbortSignal): Promise<RegistrationState>;
  setPassword(password: string, repeat: string): Promise<RegistrationState>;
  confirm(code: string): Promise<RegistrationState>;
};

const said = (code: RegisterErrorCode) => REGISTER_ERRORS[code].message;

export const REGISTER_MESSAGES = {
  UNAVAILABLE: "Registration is unavailable.",
  PASSWORD_LENGTH: `Use ${PASSWORD_MIN_LENGTH} to ${PASSWORD_MAX_LENGTH} characters.`,
  PASSWORDS_DIFFER: "The passwords don't match.",
  CODE_SHAPE: "Enter the 6-digit code from the app.",
  INVALID_INVITE: said("INVALID_INVITE"),
  ALREADY_REGISTERED: said("ALREADY_REGISTERED"),
  INVITE_BUSY: said("INVITE_BUSY"),
  SETUP_NOT_STARTED: said("SETUP_NOT_STARTED"),
  WRONG_CODE: said("INVALID_SETUP_CODE"),
  TOO_MANY_CODES: said("TOO_MANY_SETUP_CODES"),
} as const;

/** The answers that end the invite, at any step: what each says. */
const ENDINGS: Readonly<Record<string, string>> = {
  "401 INVALID_INVITE": REGISTER_MESSAGES.INVALID_INVITE,
  "409 ALREADY_REGISTERED": REGISTER_MESSAGES.ALREADY_REGISTERED,
  "403 TOO_MANY_SETUP_CODES": REGISTER_MESSAGES.TOO_MANY_CODES,
};

const API = "/api/auth";

/** Only what the flow reads from a reply. */
type Reply = { key: string; status: number; retryAfter: string | null; body: Record<string, unknown> };

async function read(response: Response): Promise<Reply> {
  const body: unknown = await response.json().catch(() => null);
  const fields = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  return {
    key: `${response.status} ${typeof fields.code === "string" ? fields.code : ""}`,
    status: response.status,
    retryAfter: response.headers.get("X-Retry-After"),
    body: fields,
  };
}

const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);

export function createMemberRegistration(
  token: string,
  send: Send = (url, init) => fetch(url, init),
): MemberRegistration {
  let state: RegistrationState = { step: "checking" };
  let invite: string | null = token;
  // Sent only to finish; set by a started setup.
  let password: string | null = null;
  let out = false;

  /** One request at a time: a call from another step, or while one is out, returns the current state and sends nothing. */
  const from = async <S extends RegistrationState["step"]>(
    step: S,
    next: (current: Extract<RegistrationState, { step: S }>) => Promise<RegistrationState>,
  ): Promise<RegistrationState> => {
    if (out || state.step !== step) {
      return state;
    }
    out = true;
    try {
      state = await next(state as Extract<RegistrationState, { step: S }>);
      if (state.step === "done" || state.step === "ended") {
        invite = null;
        password = null;
      }
      return state;
    } finally {
      out = false;
    }
  };

  /** null when the request never got a reply (a network failure or an abort). */
  const post = async (path: string, body: object, signal?: AbortSignal): Promise<Reply | null> => {
    try {
      return await read(
        await send(`${API}${path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: invite, ...body }),
          signal,
        }),
      );
    } catch {
      return null;
    }
  };

  /** An answer every step reads the same way, or null for the step's own. */
  const common = (reply: Reply | null): { ended: string } | { error: string } | null => {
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

    check: (signal) =>
      from("checking", async (current) => {
        const reply = await post(REGISTER_CHECK_PATH, {}, signal);
        if (signal?.aborted) {
          return current;
        }
        const email = reply?.status === 200 ? text(reply.body.email) : null;
        if (email !== null) {
          return { step: "password", email };
        }
        const answer = common(reply);
        if (answer && "ended" in answer) {
          return { step: "ended", error: answer.ended };
        }
        return { step: "checking", error: answer?.error ?? REGISTER_MESSAGES.UNAVAILABLE };
      }),

    setPassword: (typed, repeat) =>
      from("password", async ({ email }) => {
        if (typed.length < PASSWORD_MIN_LENGTH || typed.length > PASSWORD_MAX_LENGTH) {
          return { step: "password", email, error: REGISTER_MESSAGES.PASSWORD_LENGTH, invalid: "password" };
        }
        if (typed !== repeat) {
          return { step: "password", email, error: REGISTER_MESSAGES.PASSWORDS_DIFFER, invalid: "repeat" };
        }
        const reply = await post(REGISTER_START_PATH, {});
        const totpURI = reply?.status === 200 ? text(reply.body.totpURI) : null;
        const setupKey = totpURI?.startsWith("otpauth://totp/") ? setupKeyOf(totpURI) : null;
        if (totpURI !== null && setupKey) {
          password = typed;
          return { step: "code", email, totpURI, setupKey };
        }
        const answer = common(reply);
        if (answer && "ended" in answer) {
          return { step: "ended", error: answer.ended };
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
        const reply = await post(REGISTER_FINISH_PATH, { password, code });
        if (reply?.status === 200) {
          // The account exists now, so this is done even if the reply is odd.
          const codes = Array.isArray(reply.body.backupCodes) ? reply.body.backupCodes : [];
          return {
            step: "done",
            email: text(reply.body.email) ?? email,
            backupCodes: codes.filter((backupCode): backupCode is string => typeof backupCode === "string"),
          };
        }
        const { totpURI, setupKey } = current;
        const answer = common(reply);
        if (answer && "ended" in answer) {
          return { step: "ended", error: answer.ended };
        }
        if (answer) {
          return { step: "code", email, totpURI, setupKey, error: answer.error };
        }
        switch (reply?.key) {
          case "401 INVALID_SETUP_CODE":
            return { step: "code", email, totpURI, setupKey, error: REGISTER_MESSAGES.WRONG_CODE, invalid: "code" };
          case "400 PASSWORD_TOO_SHORT":
          case "400 PASSWORD_TOO_LONG":
            password = null;
            return { step: "password", email, error: REGISTER_MESSAGES.PASSWORD_LENGTH, invalid: "password" };
          case "400 SETUP_NOT_STARTED":
            password = null;
            return { step: "password", email, error: REGISTER_MESSAGES.SETUP_NOT_STARTED };
          default:
            return { step: "code", email, totpURI, setupKey, error: REGISTER_MESSAGES.UNAVAILABLE };
        }
      }),
  };
}
