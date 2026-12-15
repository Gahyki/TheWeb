// Signs in to BETTER_AUTH_URL the way the browser does, to show that
// production can use what the owner scripts wrote.
import { setTimeout as delay } from "node:timers/promises";
import { createOTP } from "@better-auth/utils/otp";
import type { AuthConfig } from "../server/authConfig.js";
import { SIGN_IN_BUDGET } from "../server/signInBudget.js";

/** The two-factor plugin's default code step, which server/betterAuth.ts keeps. */
const STEP = 30_000;
const ANSWER_WAIT = 30_000;

/** The terminal's settings the check uses: where production is, and the owner it signs in. */
export type SiteConfig = Pick<AuthConfig, "baseURL" | "ownerEmail">;

export type LiveCheckOptions = {
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
  answerWait?: number;
  /** When setup just accepted a code: the check starts at the next code step, so a refusal of reused codes can't stop it. */
  codeUsedAt?: number;
};

/** A problem the owner can fix; the message says what to do. */
export class LiveCheckError extends Error {}

type Answer = { status: number; key: string; body: Record<string, unknown>; retryAfter: string | null };

const RECHECK = "then run npm run owner:check";
const WRONG_CODE_EMAIL = "If alerts are set up, the \"Wrong sign-in code\" email that follows came from this check.";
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

function waitText(retryAfter: string | null) {
  const seconds = Number(retryAfter);
  if (!Number.isInteger(seconds) || seconds < 1) {
    return "a few minutes";
  }
  return seconds > 60 ? `${Math.ceil(seconds / 60)} minutes` : `${seconds} s`;
}

const answered = (step: string, answer: Answer) =>
  `The ${step} answered ${answer.key.trim()}. Vercel's runtime logs say why. Fix that, ${RECHECK}.`;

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
    return `${url} answered 404 for sign-in, so production doesn't run this version of the site. Deploy it, ${RECHECK}.`;
  }
  if (answer.status === 429) {
    return `Production is limiting sign-ins right now. Wait ${waitText(answer.retryAfter)}, ${RECHECK}.`;
  }
  return (
    `${answered("password step", answer)} "Sign-in failed to start." or "Unhandled API error." there` +
    " means a start-up or database problem, such as missing tables (npm run db:migrate, then redeploy)."
  );
}

function codeStepProblem(answer: Answer) {
  switch (answer.key) {
    case "500 ":
      return (
        "Production couldn't check the code. Most likely its BETTER_AUTH_SECRET isn't this terminal's, which" +
        " encrypted the TOTP secret; Vercel's runtime logs then say \"BETTER_AUTH_SECRET can't read the owner's TOTP secret\"." +
        ` To fix it, copy this terminal's BETTER_AUTH_SECRET into Vercel exactly (Production), redeploy, ${RECHECK}.` +
        " If Vercel's value must stay, put it in this terminal instead and run npm run owner:reset; type rotated when it asks." +
        " Either way, keep the value you choose in your password manager too, so only one secret exists."
      );
    case "401 INVALID_CODE":
      return (
        "Production refused two TOTP codes in a row. Check this computer's clock: it must be within 30 s of the" +
        " real time. If it is, Vercel's DATABASE_URL may point at another database, where this account has an" +
        ` older TOTP key. It must be the same database as DATABASE_URL_UNPOOLED here. Fix that, ${RECHECK}.` +
        " Both codes count toward the lock: 10 wrong codes in a row lock the code step for 15 minutes." +
        ` ${WRONG_CODE_EMAIL}`
      );
    case "400 TOTP_NOT_ENABLED":
      return `Production's database has no TOTP set up for this account. ${SAME_DATABASE}`;
    case "429 ACCOUNT_TEMPORARILY_LOCKED":
      return (
        "Production locked the code step after 10 wrong codes. Wait 15 minutes, then run npm run owner:check." +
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
 * secret, reads /api/me, then signs out. Resolves to whether production
 * refused a code first. Throws a LiveCheckError that says what to fix; it
 * never prints the password, the secret or a cookie.
 */
export async function checkLiveSignIn(
  { baseURL, ownerEmail }: SiteConfig,
  password: string,
  totpSecret: string,
  { fetch: send = fetch, now = () => Date.now(), sleep = delay, answerWait = ANSWER_WAIT, codeUsedAt }: LiveCheckOptions = {},
) {
  const cookies = new Map<string, string>();

  const call = async (method: "GET" | "POST", path: string, body?: object): Promise<Answer> => {
    let response: Response;
    try {
      response = await send(new URL(path, baseURL), {
        method,
        // A redirect would send the password on to another address.
        redirect: "manual",
        signal: AbortSignal.timeout(answerWait),
        headers: {
          origin: baseURL,
          ...(body ? { "content-type": "application/json" } : {}),
          ...(cookies.size > 0 ? { cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join("; ") } : {}),
        },
        body: body && JSON.stringify(body),
      });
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
      const target = new URL(response.headers.get("location") ?? "/", baseURL).origin;
      throw new LiveCheckError(
        `${baseURL} redirects to ${target}. Set BETTER_AUTH_URL to the address the site answers at, here and in Vercel` +
          ` (redeploy if you change Vercel's), ${RECHECK}.`,
      );
    }
    const json: unknown = await response.json().catch(() => null);
    const fields = typeof json === "object" && json !== null ? (json as Record<string, unknown>) : {};
    const code = typeof fields.code === "string" ? fields.code : "";
    return { status: response.status, key: `${response.status} ${code}`, body: fields, retryAfter: response.headers.get("x-retry-after") };
  };

  /** Ends the check's session; the problems so far, plus one if that fails. */
  const signOut = async (problems: string[]) => {
    const out = await call("POST", "/api/auth/sign-out", {}).catch(() => undefined);
    return out?.status === 200
      ? problems
      : [...problems, "The check couldn't sign its own session out: run npm run owner:sign-out."];
  };

  const otp = createOTP(totpSecret);
  /** The code for `step`, once this computer's clock has reached it. */
  const codeAt = async (step: number) => {
    const wait = step * STEP - now();
    if (wait > 0) {
      await sleep(wait);
    }
    return otp.hotp(step);
  };

  const signIn = await call("POST", "/api/auth/sign-in/email", { email: ownerEmail, password });
  if (signIn.status !== 200) {
    throw new LiveCheckError(passwordStepProblem(signIn, ownerEmail, baseURL));
  }
  if (signIn.body.twoFactorRedirect !== true) {
    const alone = `Production signed in with the password alone, so this account has no TOTP in its database. ${SAME_DATABASE}`;
    throw new LiveCheckError((await signOut([alone])).join("\n"));
  }

  let step = Math.max(Math.floor(now() / STEP), codeUsedAt === undefined ? 0 : Math.floor(codeUsedAt / STEP) + 1);
  let verified = await call("POST", "/api/auth/two-factor/verify-totp", { code: await codeAt(step) });
  const refused = verified.key === "401 INVALID_CODE";
  if (refused) {
    // A clock up to a minute behind, or a code just used elsewhere: the next step's code still works.
    step += 1;
    verified = await call("POST", "/api/auth/two-factor/verify-totp", { code: await codeAt(step) });
  }
  if (verified.status !== 200) {
    throw new LiveCheckError(codeStepProblem(verified));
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
  return refused;
}

/** Runs the live check and says how it went; false if production can't use the setup yet. */
export async function reportLiveCheck(
  config: SiteConfig,
  password: string,
  totpSecret: string,
  say: (text: string) => void,
  options: LiveCheckOptions = {},
) {
  say(
    `\nChecking that ${config.baseURL} signs ${config.ownerEmail} in with this setup` +
      `${options.codeUsedAt === undefined ? "" : " (it may first wait up to 30 s for a new code)"}.` +
      " It signs in once, as the browser does, then signs out. That sends an \"Owner sign-in\" email if alerts" +
      ` are set up, and uses one of the ${SIGN_IN_BUDGET.perHour} sign-ins allowed each hour.`,
  );
  let refused: boolean;
  try {
    refused = await checkLiveSignIn(config, password, totpSecret, options);
  } catch (error) {
    if (!(error instanceof LiveCheckError)) {
      throw error;
    }
    say(`\nThe check failed. ${error.message}`);
    return false;
  }
  say("Production signed in with the password and a TOTP code, then signed out again.");
  if (refused) {
    say(`It refused the first code and took the next one. ${WRONG_CODE_EMAIL}`);
  }
  return true;
}
