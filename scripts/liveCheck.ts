// Signs in to BETTER_AUTH_URL the way the browser does, to show that
// production can use what the owner scripts wrote.
import { createOTP } from "@better-auth/utils/otp";
import type { AuthConfig } from "../server/authConfig.js";
import { UNREADABLE_TOTP_SECRET } from "../server/authLog.js";
import { SIGN_IN_BUDGET } from "../server/signInBudget.js";
import type { Prompts } from "./ownerSetup.js";

/** The two-factor plugin's default code step, which server/betterAuth.ts keeps. */
const STEP = 30_000;
/** So the host that answers can't pick a code that works much later than now. */
const MAX_OFFSET = 2 * 60_000;
const ANSWER_WAIT = 30_000;
/** Tells the check's own rows in the sign-in log and its emails from others'. The client sets it, so it proves nothing. */
export const LIVE_CHECK_USER_AGENT = "TheWeb owner live check";

/** The terminal's settings the check uses: where production is, and the owner it signs in. */
export type SiteConfig = Pick<AuthConfig, "baseURL" | "ownerEmail">;

export type LiveCheckOptions = {
  fetch?: typeof fetch;
  now?: () => number;
  answerWait?: number;
};

/** A problem the owner can fix; the message says what to do. */
export class LiveCheckError extends Error {}

/** `offset` is production's clock minus this computer's, from the Date header. */
type Answer = {
  status: number;
  key: string;
  body: Record<string, unknown>;
  retryAfter: string | null;
  requestId: string;
  offset?: number;
};

const RECHECK = "then run npm run owner:check";
const SAME_DATABASE =
  "Vercel's DATABASE_URL must point at the same database as DATABASE_URL_UNPOOLED here." +
  ` Fix Vercel's, redeploy, ${RECHECK}.`;

function reason(error: unknown, wait: number) {
  if (error instanceof DOMException && error.name === "TimeoutError") {
    return `no answer in ${wait / 1000} s`;
  }
  const cause = error instanceof Error ? error.cause : undefined;
  if (cause instanceof Error) {
    return "code" in cause && typeof cause.code === "string" ? cause.code : cause.message;
  }
  return error instanceof Error ? error.message : String(error);
}

/** A value from the site if it is safe to print (no spaces, line breaks or terminal escapes), else "". */
const printable = (value: unknown) => (typeof value === "string" && /^[\w:.-]{1,128}$/.test(value) ? value : "");

function fieldsOf(text: string): Record<string, unknown> {
  try {
    const json: unknown = JSON.parse(text);
    return typeof json === "object" && json !== null ? (json as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function waitText(retryAfter: string | null) {
  const seconds = Number(retryAfter);
  if (!Number.isInteger(seconds) || seconds < 1) {
    return "a few minutes";
  }
  return seconds > 60 ? `${Math.ceil(seconds / 60)} minutes` : `${seconds} s`;
}

/** For answers the check doesn't expect: what came back, and where to look. */
function answered(step: string, answer: Answer) {
  const id = answer.requestId ? ` (Vercel request ID ${answer.requestId})` : "";
  const look =
    answer.status >= 500
      ? "Vercel's runtime logs may say why; fix that"
      : "Check that BETTER_AUTH_URL here is the site, and that no Vercel Firewall rule refuses the check";
  return `The ${step} answered ${answer.key.trim()}${id}. ${look}, ${RECHECK}.`;
}

function passwordStepProblem(answer: Answer, email: string, url: string) {
  switch (answer.key) {
    case "401 INVALID_EMAIL_OR_PASSWORD":
      return `Production refused the password for ${email}, though this database accepts it. ${SAME_DATABASE}`;
    case "403 INVALID_ORIGIN":
      return (
        `Production refused requests from ${url}. Vercel's BETTER_AUTH_URL must be ${url}, the same as here.` +
        ` Fix the wrong one (redeploy if it is Vercel's), ${RECHECK}.`
      );
  }
  if (answer.status === 503 && answer.body.error === "Sign-in is not configured.") {
    return (
      "Production isn't running with these settings: it answers \"Sign-in is not configured.\"." +
      " Set BETTER_AUTH_URL, BETTER_AUTH_SECRET, DATABASE_URL and AUTH_OWNER_EMAIL in Vercel (Production)," +
      ` redeploy, ${RECHECK}. If they are set, Vercel's runtime logs name the one that is missing or wrong.`
    );
  }
  if (answer.status === 404) {
    return `${url} answered 404 for sign-in. Check BETTER_AUTH_URL here, or deploy a version of the site with owner sign-in, ${RECHECK}.`;
  }
  if (answer.status === 429) {
    return `Production is limiting sign-ins right now. Wait ${waitText(answer.retryAfter)}, ${RECHECK}.`;
  }
  const problem = answered("password step", answer);
  return answer.status >= 500
    ? `${problem} In those logs, "Sign-in failed to start." or "Unhandled API error." means a start-up or database` +
        " problem, such as missing tables (npm run db:migrate, then redeploy)."
    : problem;
}

function codeStepProblem(answer: Answer, ownClock: boolean) {
  switch (answer.key) {
    case "500 ":
      return (
        "Production couldn't check the code. Most likely its BETTER_AUTH_SECRET isn't this terminal's, which" +
        ` encrypted the TOTP secret; Vercel's runtime logs then say "${UNREADABLE_TOTP_SECRET.split(";")[0]}".` +
        ` To fix it, copy this terminal's BETTER_AUTH_SECRET into Vercel exactly (Production), redeploy, ${RECHECK}.` +
        " If Vercel's value must stay, put it in this terminal instead and run npm run owner:reset; type rotated when it asks." +
        " Either way, keep the value you choose in your password manager too, so only one secret exists."
      );
    case "401 INVALID_CODE":
      return (
        "Production refused the TOTP code. Most likely Vercel's DATABASE_URL points at another database, where this" +
        ` account has an older TOTP key. It must be the same database as DATABASE_URL_UNPOOLED here. Fix that, ${RECHECK}.` +
        (ownClock
          ? " Production's answer had no Date header, so the code came from this computer's clock: check that it is within 30 s of the real time."
          : "") +
        " The refused code counts toward the lock: 10 wrong codes in a row lock the code step for 15 minutes." +
        ' If a "Wrong sign-in code" email arrives, it came from this check.'
      );
    case "400 TOTP_NOT_ENABLED":
      return `Production's database has no TOTP set up for this account. ${SAME_DATABASE}`;
    case "429 ACCOUNT_TEMPORARILY_LOCKED":
      return (
        "Production locked the code step after 10 wrong codes. Wait up to 15 minutes, then run npm run owner:check." +
        " If neither you nor owner:check sent those codes, follow Recovery in docs/owner-sign-in.md."
      );
    default:
      return answer.status === 429
        ? `Production is limiting code checks right now. Wait ${waitText(answer.retryAfter)}, ${RECHECK}.`
        : answered("code step", answer);
  }
}

function ownerCheckProblem(answer: Answer, email: string) {
  if (answer.key === "403 not_allowed") {
    return (
      `Production signed in, but /api/me refused the account: Vercel's AUTH_OWNER_EMAIL isn't ${email},` +
      ` this account's email (and AUTH_OWNER_EMAIL here). Set Vercel's to ${email}, redeploy, ${RECHECK}.`
    );
  }
  return answered("/api/me check", answer);
}

/**
 * Signs in to BETTER_AUTH_URL with the password and a code from the TOTP
 * secret, reads /api/me, then signs out and makes sure the session is gone.
 * Throws a LiveCheckError that says what to fix; it never prints the
 * password, the secret or a cookie.
 */
export async function checkLiveSignIn(
  { baseURL, ownerEmail }: SiteConfig,
  password: string,
  totpSecret: string,
  { fetch: send = fetch, now = () => Date.now(), answerWait = ANSWER_WAIT }: LiveCheckOptions = {},
) {
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
    throw new LiveCheckError(
      `NODE_TLS_REJECT_UNAUTHORIZED=0 turns off certificate checks, so nothing was sent. Unset it, ${RECHECK}.`,
    );
  }
  const cookies = new Map<string, string>();
  const cookieHeader = () => [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");

  const call = async (method: "GET" | "POST", path: string, body?: object, cookie = cookieHeader()): Promise<Answer> => {
    let response: Response;
    let text: string;
    try {
      response = await send(new URL(path, baseURL), {
        method,
        // A redirect would send the password on to another address.
        redirect: "manual",
        signal: AbortSignal.timeout(answerWait),
        headers: {
          origin: baseURL,
          "user-agent": LIVE_CHECK_USER_AGENT,
          ...(body ? { "content-type": "application/json" } : {}),
          ...(cookie ? { cookie } : {}),
        },
        body: body && JSON.stringify(body),
      });
      text = await response.text();
    } catch (error) {
      throw new LiveCheckError(
        `Can't reach ${baseURL} (${reason(error, answerWait)}). Check BETTER_AUTH_URL here and that the site is up, ${RECHECK}.`,
      );
    }
    // Cookies as the browser keeps them, whatever their names (__Secure- on https).
    for (const cookie of response.headers.getSetCookie()) {
      const [name, ...value] = (cookie.split(";")[0] ?? "").split("=");
      if (value.join("=") === "") {
        cookies.delete(name.trim());
      } else {
        cookies.set(name.trim(), value.join("="));
      }
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location") ?? "";
      // "null" for an address it can't read, or one without an origin.
      const target = URL.canParse(location, baseURL) ? new URL(location, baseURL).origin : "null";
      throw new LiveCheckError(
        target === "null" || target === baseURL
          ? `${baseURL} answered ${response.status}, a redirect the check doesn't follow. Check that BETTER_AUTH_URL here is the site, ${RECHECK}.`
          : `${baseURL} redirects to ${target}. Set BETTER_AUTH_URL to the address the site answers at, here and in Vercel` +
              ` (redeploy if you change Vercel's), ${RECHECK}.`,
      );
    }
    const fields = fieldsOf(text);
    const date = Date.parse(response.headers.get("date") ?? "");
    return {
      status: response.status,
      key: `${response.status} ${printable(fields.code)}`,
      body: fields,
      retryAfter: response.headers.get("x-retry-after"),
      requestId: printable(response.headers.get("x-vercel-id")),
      offset: Number.isNaN(date) ? undefined : date - now(),
    };
  };

  /** Ends the check's session and makes sure it is gone; the problems so far, plus one if it isn't. */
  const signOut = async (problems: string[]) => {
    const session = cookieHeader();
    const out = await call("POST", "/api/auth/sign-out", {}).catch(() => undefined);
    // Better Auth answers 200 even if it couldn't delete the session, so /api/me tries the old cookie.
    const after = out?.status === 200 ? await call("GET", "/api/me", undefined, session).catch(() => undefined) : undefined;
    return after?.key === "401 signed_out"
      ? problems
      : [...problems, "The check couldn't sign its own session out: run npm run owner:sign-out."];
  };

  const signIn = await call("POST", "/api/auth/sign-in/email", { email: ownerEmail, password });
  if (signIn.status !== 200) {
    throw new LiveCheckError(passwordStepProblem(signIn, ownerEmail, baseURL));
  }
  if (signIn.body.twoFactorRedirect !== true) {
    if (typeof signIn.body.token !== "string") {
      throw new LiveCheckError(answered("password step", signIn));
    }
    const alone = `Production signed in with the password alone, so this account has no TOTP in its database. ${SAME_DATABASE}`;
    throw new LiveCheckError((await signOut([alone])).join("\n"));
  }

  // The code for production's clock, so this computer's doesn't matter, within MAX_OFFSET.
  const offset = signIn.offset ?? 0;
  if (Math.abs(offset) > MAX_OFFSET) {
    throw new LiveCheckError(
      `Production's clock and this computer's differ by ${Math.round(Math.abs(offset) / 1000)} s, so no TOTP code was sent.` +
        ` Set this computer's clock to the real time, ${RECHECK}. If it is right, check that BETTER_AUTH_URL here is the site.`,
    );
  }
  const code = await createOTP(totpSecret).hotp(Math.floor((now() + offset) / STEP));
  const verified = await call("POST", "/api/auth/two-factor/verify-totp", { code });
  if (verified.status !== 200) {
    throw new LiveCheckError(codeStepProblem(verified, signIn.offset === undefined));
  }

  const me = await call("GET", "/api/me").catch((error: unknown) => {
    if (error instanceof LiveCheckError) {
      return error.message;
    }
    throw error;
  });
  const problems = await signOut(
    typeof me === "string" ? [me] : me.status === 200 ? [] : [ownerCheckProblem(me, ownerEmail)],
  );
  if (problems.length > 0) {
    throw new LiveCheckError(problems.join("\n"));
  }
}

/** Asks before it sends anything, runs the live check and says how it went; false if it didn't pass. */
export async function reportLiveCheck(
  config: SiteConfig,
  password: string,
  totpSecret: string,
  { say, ask }: Pick<Prompts, "say" | "ask">,
  options: LiveCheckOptions = {},
) {
  const host = new URL(config.baseURL).host;
  say(
    `\nChecking that ${config.baseURL} signs ${config.ownerEmail} in with this setup. It sends the password and a` +
      " TOTP code there, signs in once as the browser does, then signs out. That sends an \"Owner sign-in\" email if" +
      ` alerts are set up, and uses one of the ${SIGN_IN_BUDGET.perHour} sign-ins allowed each hour.`,
  );
  if ((await ask(`Type ${host} to send them there: `)) !== host) {
    say(`\nNot confirmed, so nothing was sent. If BETTER_AUTH_URL here is wrong, fix it, ${RECHECK}.`);
    return false;
  }
  try {
    await checkLiveSignIn(config, password, totpSecret, options);
  } catch (error) {
    if (!(error instanceof LiveCheckError)) {
      throw error;
    }
    say(`\nThe check failed. ${error.message}`);
    return false;
  }
  say("Production signed in with the password and a TOTP code, then signed out again.");
  return true;
}
