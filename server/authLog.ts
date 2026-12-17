import { setTimeout as delay } from "node:timers/promises";
import { BASE_ERROR_CODES } from "@better-auth/core/error";
import { normalizeIP } from "@better-auth/core/utils/ip";
import { TWO_FACTOR_ERROR_CODES } from "better-auth/plugins/two-factor";
import type { Request, Response } from "express";
import { type Auth, type AuthAdapter, type CodeStepUser, codeStepUserOf, roleOf, SECOND_FACTOR_PATHS } from "./betterAuth.js";
import {
  type AccountRole,
  type InviteRole,
  isAccountRole,
  isInviteRole,
  REGISTER_FINISH_PATH,
  REGISTER_PATHS,
  type RegisterErrorCode,
} from "./registrationContract.js";
import { HOUR, takeSlot } from "./signInBudget.js";
import { decryptTotpSecret } from "./totpSecret.js";

const RETENTION = 90 * 24 * HOUR;
const ALERT_WAIT = 3_000;
/** Past this many new counted rows in an hour, clients share one row per answer. */
const COUNTED_ROWS_PER_HOUR = 50;
const LOGGED_PATHS: ReadonlySet<string> = new Set(["/sign-in/email", ...SECOND_FACTOR_PATHS, ...REGISTER_PATHS]);
/** Wrong codes that use up a pending sign-in's tries: 5 of them, then the one that ends it. */
const USES_A_TRY: ReadonlySet<string> = new Set(
  (["INVALID_CODE", "INVALID_BACKUP_CODE", "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE"] as const).map(
    (key) => TWO_FACTOR_ERROR_CODES[key].code,
  ),
);
/** A locked-out code uses up no try, so it's counted, but it still mails. */
const WRONG_CODE: ReadonlySet<string> = new Set([...USES_A_TRY, TWO_FACTOR_ERROR_CODES.ACCOUNT_TEMPORARILY_LOCKED.code]);
/** Registration answers past a valid invite get their own row; the rest are counted. */
const REGISTER_OWN_ROW: ReadonlySet<string> = new Set([
  ...(["INVALID_SETUP_CODE", "TOO_MANY_SETUP_CODES", "SETUP_NOT_STARTED", "INVITE_BUSY", "ALREADY_REGISTERED"] satisfies RegisterErrorCode[]),
  BASE_ERROR_CODES.PASSWORD_TOO_SHORT.code,
  BASE_ERROR_CODES.PASSWORD_TOO_LONG.code,
  "REGISTRATION_FAILED",
]);
export const UNREADABLE_TOTP_SECRET =
  "Sign-in: BETTER_AUTH_SECRET can't read the owner's TOTP secret; it isn't the secret used at setup. See Recovery in docs/owner-sign-in.md.";
export const UNREADABLE_MEMBER_TOTP_SECRET =
  "Sign-in: BETTER_AUTH_SECRET can't read this member's TOTP secret; it isn't the secret used when they registered. See Members in docs/owner-sign-in.md.";
export const UNREADABLE_PREMIUM_TOTP_SECRET =
  "Sign-in: BETTER_AUTH_SECRET can't read this premium account's TOTP secret; it isn't the secret used when they registered. See Members in docs/owner-sign-in.md.";
/** Accounts whose codes send no email and take no wrong-code slot, by name: a code whose account isn't known still mails. */
const NOT_OWNER: ReadonlySet<AccountRole | null> = new Set(["premium", "member"]);
const REGISTERED: Readonly<Record<InviteRole, string>> = { member: "New member registered", premium: "New premium account registered" };

export type SendAlert = (subject: string, text: string) => Promise<void>;

type AuthEvent = {
  ipAddress: string | null;
  userAgent: string | null;
  path: string;
  status: number;
  code: string | null;
  account: AccountRole | null;
};

/** The answer's fields the log reads: never the rest of the body. */
type Answer = { code: string | null; email: string | null; role: InviteRole | null };

/** What to hand toNodeHandler. `logCode` is the log's code for an answer Express writes itself; those bodies carry none. */
type LoggedAuth = { handler: Auth["handler"]; logCode?: string };

/**
 * Own row for each sign-in answer but a 429, each correct code or code that used up a try, and each
 * registration answer past a valid invite; the rest are counted.
 */
function ownRow(event: AuthEvent) {
  if (event.path === "/sign-in/email") {
    return event.status !== 429;
  }
  if (REGISTER_PATHS.has(event.path)) {
    return event.status === 200 || REGISTER_OWN_ROW.has(event.code ?? "");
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
  const answer = [event.path, event.status, event.code ?? "", event.account ?? "", hour].join("|");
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
function alertFor(event: AuthEvent, answer: Answer, now: number, firstWrongCode: boolean) {
  const when = new Date(now).toISOString();
  const recovery = "If that wasn't you, follow Recovery in docs/owner-sign-in.md.";
  const client =
    `\n\nIP: ${event.ipAddress ?? "unknown"}\n` +
    `User agent (sent by the client): ${event.userAgent === null ? "none" : JSON.stringify(event.userAgent)}`;
  if (event.path === REGISTER_FINISH_PATH && event.status === 200) {
    const role = answer.role ?? "member";
    return {
      subject: REGISTERED[role],
      text:
        `A ${role} account was registered with an invite at ${when}. If you didn't send that invite, remove the account:` +
        ` see Members in docs/owner-sign-in.md.\n\nEmail (from the invite): ${answer.email}${client}`,
    };
  }
  // Premium accounts' and members' sign-ins send no email.
  if (SECOND_FACTOR_PATHS.has(event.path) && event.status === 200 && !NOT_OWNER.has(event.account)) {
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

const stringOrNull = (value: unknown) => (typeof value === "string" ? value : null);

function answerOf(body: string, path: string, status: number): Answer {
  try {
    const parsed = JSON.parse(body);
    const registered = path === REGISTER_FINISH_PATH && status === 200;
    return {
      code: stringOrNull(parsed?.code),
      email: registered ? stringOrNull(parsed?.email) : null,
      role: registered && isInviteRole(parsed?.role) ? parsed.role : null,
    };
  } catch {
    return { code: null, email: null, role: null };
  }
}

const UNREADABLE_LINES: Readonly<Record<AccountRole, string>> = {
  owner: UNREADABLE_TOTP_SECRET,
  premium: UNREADABLE_PREMIUM_TOTP_SECRET,
  member: UNREADABLE_MEMBER_TOTP_SECRET,
};

/** After a code check's 500: Better Auth logs only "invalid tag" when the secret is wrong, so say it plainly. */
async function explainCodeCheckFault(auth: Auth, user: CodeStepUser) {
  const context = await auth.$context;
  const totp = await context.adapter.findOne<{ secret: string }>({
    model: "twoFactor",
    where: [{ field: "userId", value: user.id }],
  });
  if (totp && (await decryptTotpSecret(context, totp.secret)) === undefined) {
    // The stored role, not AUTH_OWNER_EMAIL, so a wrong one there doesn't hide or change the line.
    console.error(isAccountRole(user.role) ? UNREADABLE_LINES[user.role] : UNREADABLE_MEMBER_TOTP_SECRET);
  }
}

/** One per app: it keeps the hour it last pruned in. */
export function createSignInLog(sendAlert: SendAlert | undefined, ownerEmail: string | undefined) {
  let prunedHour: number | undefined;

  /** The account an answer is for, when it is known; never from a register body. */
  async function accountOf(
    auth: Auth,
    request: Request,
    webRequest: globalThis.Request | undefined,
    path: string,
    status: number,
    answer: Answer,
  ): Promise<AccountRole | null> {
    if (ownerEmail === undefined) {
      return null;
    }
    if (path === "/sign-in/email") {
      const email: unknown = request.body?.email;
      const address = typeof email === "string" ? email.trim().toLowerCase() : null;
      if (address === ownerEmail) {
        return "owner";
      }
      if (address === null || status !== 200) {
        return null;
      }
      // The password was right, so the account exists; its role is the database's.
      const found = await auth.$context.then((context) => context.internalAdapter.findUserByEmail(address)).catch(() => null);
      return roleOf(found?.user, ownerEmail);
    }
    if (SECOND_FACTOR_PATHS.has(path)) {
      const user = webRequest && codeStepUserOf(webRequest);
      return user ? roleOf(user, ownerEmail) : null;
    }
    return path === REGISTER_FINISH_PATH && status === 200 ? answer.role : null;
  }

  async function record(auth: Auth, event: AuthEvent, answer: Answer) {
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
    // Premium accounts' and members' wrong codes take no slot, so they can't quiet the owner's.
    const firstWrongCode =
      WRONG_CODE.has(event.code ?? "") &&
      !NOT_OWNER.has(event.account) &&
      (await takeSlot(adapter, slot, 1, hourEnd).catch((error: unknown) => {
        claimFailed(error);
        return true;
      }));
    const mail = alertFor(event, answer, now, firstWrongCode);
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
    const log = (status: number, answer: Answer, webRequest?: globalThis.Request) =>
      accountOf(auth, request, webRequest, path, status, answer)
        .then((account) =>
          record(
            auth,
            {
              ipAddress: request.ip?.slice(0, 64) ?? null,
              userAgent: request.get("user-agent")?.slice(0, 256) ?? null,
              path,
              status,
              code: answer.code,
              account,
            },
            answer,
          ),
        )
        .catch(writeFailed);
    const end = response.end.bind(response) as (...args: unknown[]) => Response;
    response.end = ((...args: unknown[]) => {
      log(response.statusCode, { code: logged.logCode ?? null, email: null, role: null }).finally(() => end(...args));
      return response;
    }) as Response["end"];
    logged.handler = async (webRequest) => {
      const answer = await auth.handler(webRequest);
      response.end = end as Response["end"];
      // Set only for code checks.
      const user = codeStepUserOf(webRequest);
      if (answer.status === 500 && user) {
        // The answer stays Better Auth's; a failed look-up only loses the line.
        await explainCodeCheckFault(auth, user).catch(() => {});
      }
      await log(answer.status, answerOf(await answer.clone().text(), path, answer.status), webRequest);
      return answer;
    };
    return logged;
  };
}
