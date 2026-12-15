import { setTimeout as delay } from "node:timers/promises";
import { normalizeIP } from "@better-auth/core/utils/ip";
import { TWO_FACTOR_ERROR_CODES } from "better-auth/plugins/two-factor";
import type { Request, Response } from "express";
import { type Auth, type AuthAdapter, SECOND_FACTOR_PATHS } from "./betterAuth.js";
import { HOUR, takeSlot } from "./signInBudget.js";
import { decryptTotpSecret } from "./totpSecret.js";

const RETENTION = 90 * 24 * HOUR;
const ALERT_WAIT = 3_000;
/** Past this many new counted rows in an hour, clients share one row per answer. */
const COUNTED_ROWS_PER_HOUR = 50;
const LOGGED_PATHS: ReadonlySet<string> = new Set(["/sign-in/email", ...SECOND_FACTOR_PATHS]);
/** Wrong codes that use up a pending sign-in's tries: 5 of them, then the one that ends it. */
const USES_A_TRY: ReadonlySet<string> = new Set(
  (["INVALID_CODE", "INVALID_BACKUP_CODE", "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE"] as const).map(
    (key) => TWO_FACTOR_ERROR_CODES[key].code,
  ),
);
/** A locked-out code uses up no try, so it's counted, but it still mails. */
const WRONG_CODE: ReadonlySet<string> = new Set([...USES_A_TRY, TWO_FACTOR_ERROR_CODES.ACCOUNT_TEMPORARILY_LOCKED.code]);
export const UNREADABLE_TOTP_SECRET =
  "Sign-in: BETTER_AUTH_SECRET can't read the owner's TOTP secret; it isn't the secret used at setup. See Recovery in docs/owner-sign-in.md.";

export type SendAlert = (subject: string, text: string) => Promise<void>;

type AuthEvent = { ipAddress: string | null; userAgent: string | null; path: string; status: number; code: string | null };

/** What to hand toNodeHandler. `logCode` is the log's code for an answer Express writes itself; those bodies carry none. */
type LoggedAuth = { handler: Auth["handler"]; logCode?: string };

/** Own row for each sign-in answer but a 429, and each correct code or code that used up a try; the rest are counted. */
function ownRow(event: AuthEvent) {
  if (event.path === "/sign-in/email") {
    return event.status !== 429;
  }
  return event.status === 200 || USES_A_TRY.has(event.code ?? "");
}

const addOne = (adapter: AuthAdapter, bucket: string) =>
  adapter.incrementOne({ model: "authEvent", where: [{ field: "bucket", value: bucket }], increment: { count: 1 } });

/** Creates the bucket's row, or counts against it if another instance created it first. */
async function createCounted(adapter: AuthAdapter, bucket: string, row: AuthEvent, now: number) {
  try {
    await adapter.create({ model: "authEvent", data: { ...row, createdAt: new Date(now), bucket, count: 1 } });
  } catch (error) {
    if (!(await addOne(adapter, bucket))) {
      throw error;
    }
  }
}

async function countRefused(adapter: AuthAdapter, event: AuthEvent, now: number, hour: number) {
  const answer = [event.path, event.status, event.code ?? "", hour].join("|");
  // Better Auth limits an IPv6 client by its /64, so count it the same way.
  const own = `${normalizeIP(event.ipAddress ?? "", { ipv6Subnet: 64 })}|${answer}`;
  if (await addOne(adapter, own)) {
    return;
  }
  const hourEnd = (hour + 1) * HOUR;
  if (await takeSlot(adapter, `sign-in-log|counted-rows|${hourEnd}`, COUNTED_ROWS_PER_HOUR, hourEnd)) {
    await createCounted(adapter, own, event, now);
    return;
  }
  const shared = `*|${answer}`;
  if (!(await addOne(adapter, shared))) {
    await createCounted(adapter, shared, { ...event, ipAddress: null, userAgent: null }, now);
  }
}

const logFailure = (line: string) => (error: unknown) => {
  console.error(line, error instanceof Error ? error.message : error);
};
const writeFailed = logFailure("Sign-in log write failed.");
const claimFailed = logFailure("Sign-in alert claim failed.");

/** The fixed sentences come first; the values a client sends go last, on their own lines. */
function alertFor(event: AuthEvent, now: number, firstWrongCode: boolean) {
  const when = new Date(now).toISOString();
  const recovery = "If that wasn't you, follow Recovery in docs/owner-sign-in.md.";
  const client =
    `\n\nIP: ${event.ipAddress ?? "unknown"}\n` +
    `User agent (sent by the client): ${event.userAgent === null ? "none" : JSON.stringify(event.userAgent)}`;
  if (SECOND_FACTOR_PATHS.has(event.path) && event.status === 200) {
    const kind = event.path.endsWith("backup-code") ? "backup code" : "TOTP code";
    return { subject: "Owner sign-in", text: `A correct ${kind} was accepted at ${when}. ${recovery}${client}` };
  }
  if (firstWrongCode) {
    return {
      subject: "Wrong sign-in code",
      text:
        `A wrong or locked-out code was sent at ${when}. It only gets that far after a correct password or with a live session.` +
        ` Later ones this hour send no email; the sign-in log has them. ${recovery}${client}`,
    };
  }
}

function codeOf(body: string) {
  try {
    const code = JSON.parse(body)?.code;
    return typeof code === "string" ? code : null;
  } catch {
    return null;
  }
}

/** After a code check's 500: Better Auth logs only "invalid tag" when the secret is wrong, so say it plainly. */
async function explainCodeCheckFault(auth: Auth) {
  const context = await auth.$context;
  // The one account's row, found without AUTH_OWNER_EMAIL, so a wrong one there doesn't hide the line.
  const [totp] = await context.adapter.findMany<{ secret: string }>({ model: "twoFactor", limit: 1 });
  if (totp && (await decryptTotpSecret(context, totp.secret)) === undefined) {
    console.error(UNREADABLE_TOTP_SECRET);
  }
}

/** One per app: it keeps the hour it last pruned in. */
export function createSignInLog(sendAlert: SendAlert | undefined) {
  let prunedHour: number | undefined;

  async function record(auth: Auth, event: AuthEvent) {
    const { adapter } = await auth.$context;
    const now = Date.now();
    const hour = Math.floor(now / HOUR);
    const written = await (
      ownRow(event)
        ? adapter.create({ model: "authEvent", data: { ...event, createdAt: new Date(now), count: 1 } })
        : countRefused(adapter, event, now, hour)
    ).then(
      () => true,
      (error: unknown) => {
        writeFailed(error);
        return false;
      },
    );
    // One slot an hour, so wrong codes sent at once mail once; if taking it fails, an extra email beats none.
    const hourEnd = (hour + 1) * HOUR;
    const slot = `sign-in-log|wrong-code|${hourEnd}`;
    const firstWrongCode =
      WRONG_CODE.has(event.code ?? "") &&
      (await takeSlot(adapter, slot, 1, hourEnd).catch((error: unknown) => {
        claimFailed(error);
        return true;
      }));
    const mail = alertFor(event, now, firstWrongCode);
    if (mail && sendAlert) {
      const sent = sendAlert(mail.subject, mail.text).catch(async (error: unknown) => {
        console.error("Sign-in alert failed.", error instanceof Error ? error.message : error);
        if (firstWrongCode) {
          // Give the slot back, so the hour's next wrong code tries again.
          await adapter.deleteMany({ model: "rateLimit", where: [{ field: "key", value: slot }] }).catch(claimFailed);
        }
      });
      // A slow mail server holds the answer this long at most.
      if ((await Promise.race([sent, delay(ALERT_WAIT, "late", { ref: false })])) === "late") {
        console.error("Sign-in alert still sending after 3 s.");
      }
    }
    // Once an hour, and not after a failed write, so an outage adds no third wait.
    if (written && prunedHour !== hour) {
      prunedHour = hour;
      await adapter
        .deleteMany({ model: "authEvent", where: [{ field: "createdAt", operator: "lt", value: new Date(now - RETENTION) }] })
        .catch(logFailure("Sign-in log prune failed."));
    }
  }

  /** Logs Better Auth's answer before it is written, and Express's own answers as they end; the answer waits for the row. */
  return (auth: Auth, request: Request, response: Response, path: string): LoggedAuth => {
    const logged: LoggedAuth = { handler: auth.handler };
    if (!LOGGED_PATHS.has(path)) {
      return logged;
    }
    const log = (status: number, code: string | null) =>
      record(auth, {
        ipAddress: request.ip?.slice(0, 64) ?? null,
        userAgent: request.get("user-agent")?.slice(0, 256) ?? null,
        path,
        status,
        code,
      }).catch(writeFailed);
    const end = response.end.bind(response) as (...args: unknown[]) => Response;
    response.end = ((...args: unknown[]) => {
      log(response.statusCode, logged.logCode ?? null).finally(() => end(...args));
      return response;
    }) as Response["end"];
    logged.handler = async (webRequest) => {
      const answer = await auth.handler(webRequest);
      response.end = end as Response["end"];
      if (answer.status === 500 && SECOND_FACTOR_PATHS.has(path)) {
        // The answer stays Better Auth's; a failed look-up only loses the line.
        await explainCodeCheckFault(auth).catch(() => {});
      }
      await log(answer.status, codeOf(await answer.clone().text()));
      return answer;
    };
    return logged;
  };
}
