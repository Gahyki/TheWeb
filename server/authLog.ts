import { isIPv6 } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import type { Request, Response } from "express";
import { type Auth, SECOND_FACTOR_PATHS } from "./betterAuth.js";

const HOUR = 60 * 60_000;
const RETENTION = 90 * 24 * HOUR;
const ALERT_WAIT = 3_000;
const LOGGED_PATHS: ReadonlySet<string> = new Set([
  "/sign-in/email",
  "/two-factor/verify-totp",
  "/two-factor/verify-backup-code",
]);
const WRONG_CODE: ReadonlySet<string> = new Set([
  "INVALID_CODE",
  "INVALID_BACKUP_CODE",
  "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE",
  "ACCOUNT_TEMPORARILY_LOCKED",
]);

export type SendAlert = (subject: string, text: string) => Promise<void>;

type Adapter = Awaited<Auth["$context"]>["adapter"];
type Event = { ipAddress: string | null; userAgent: string | null; path: string; status: number; code: string | null };

/** Better Auth limits an IPv6 client by its /64, so count it the same way. */
function client(ip: string | null) {
  if (!ip || !isIPv6(ip) || ip.includes(".")) {
    return ip;
  }
  const [head, tail] = ip.split("%")[0].split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array.from({ length: 8 - left.length - right.length }, () => "0"), ...right];
  return `${groups
    .slice(0, 4)
    .map((group) => group.padStart(4, "0"))
    .join(":")
    .toLowerCase()}::/64`;
}

/** A row each for sign-ins that passed the budget and code checks past the password; the rest are counted. */
function kept(event: Event) {
  if (event.path === "/sign-in/email") {
    return event.status !== 429;
  }
  return event.status === 200 || WRONG_CODE.has(event.code ?? "");
}

async function countRefused(adapter: Adapter, event: Event, now: number, retried = false): Promise<void> {
  const bucket = [client(event.ipAddress), event.path, event.status, event.code ?? "", Math.floor(now / HOUR)].join("|");
  const where = [{ field: "bucket", value: bucket }];
  if (await adapter.incrementOne({ model: "authEvent", where, increment: { count: 1 } })) {
    return;
  }
  try {
    await adapter.create({ model: "authEvent", data: { ...event, createdAt: new Date(now), bucket, count: 1 } });
  } catch (error) {
    // Another instance created the row first; count against it instead.
    if (retried) {
      throw error;
    }
    await countRefused(adapter, event, now, true);
  }
}

/** Writes the row; the hour's first wrong code claims a unique bucket, so codes sent at once mail only once. */
async function store(adapter: Adapter, event: Event, now: number) {
  const row = { ...event, createdAt: new Date(now), count: 1 };
  if (WRONG_CODE.has(event.code ?? "")) {
    const bucket = `wrong-code|${Math.floor(now / HOUR)}`;
    const claimed =
      !(await adapter.findOne({ model: "authEvent", where: [{ field: "bucket", value: bucket }] })) &&
      (await adapter.create({ model: "authEvent", data: { ...row, bucket } }).then(
        () => true,
        () => false,
      ));
    if (claimed) {
      return true;
    }
  }
  await adapter.create({ model: "authEvent", data: row });
  return false;
}

function alertFor(event: Event, now: number, firstWrongCode: boolean) {
  const when = new Date(now).toISOString();
  const from = `${event.ipAddress ?? "unknown IP"} (${event.userAgent ?? "unknown browser"})`;
  if (SECOND_FACTOR_PATHS.has(event.path) && event.status === 200) {
    const kind = event.path.endsWith("backup-code") ? "backup code" : "TOTP code";
    return { subject: "Owner sign-in", text: `A correct ${kind} was accepted at ${when} from ${from}.` };
  }
  if (firstWrongCode) {
    return {
      subject: "Wrong sign-in code",
      text:
        `A wrong or locked-out code was sent at ${when} from ${from}. It only gets that far after a correct password.` +
        " Later ones this hour send no email; the sign-in log has them. If that wasn't you, follow Recovery in docs/owner-sign-in.md.",
    };
  }
}

async function record(auth: Auth, event: Event, sendAlert: SendAlert | undefined) {
  const { adapter } = await auth.$context;
  const now = Date.now();
  if (!kept(event)) {
    await countRefused(adapter, event, now);
    return;
  }
  const mail = alertFor(event, now, await store(adapter, event, now));
  if (mail && sendAlert) {
    const sent = sendAlert(mail.subject, mail.text).catch((error: unknown) => {
      console.error("Sign-in alert failed.", error instanceof Error ? error.message : error);
    });
    // A slow mail server holds the answer this long at most.
    await Promise.race([sent, delay(ALERT_WAIT, undefined, { ref: false })]);
  }
  await adapter
    .deleteMany({ model: "authEvent", where: [{ field: "createdAt", operator: "lt", value: new Date(now - RETENTION) }] })
    .catch((error: unknown) => {
      console.error("Sign-in log prune failed.", error instanceof Error ? error.message : error);
    });
}

/**
 * Records the answer to a password or code request in the sign-in log. The
 * response is held until the row is written: a serverless instance may stop
 * as soon as it has answered.
 */
export function logAuthResponse(auth: Auth, request: Request, response: Response, path: string, sendAlert?: SendAlert) {
  if (!LOGGED_PATHS.has(path)) {
    return;
  }
  const chunks: Buffer[] = [];
  const writes: unknown[][] = [];
  const keep = (chunk: unknown) => {
    if (typeof chunk === "string" || chunk instanceof Uint8Array) {
      chunks.push(Buffer.from(chunk));
    }
  };
  const write = response.write.bind(response) as (...args: unknown[]) => boolean;
  const end = response.end.bind(response) as (...args: unknown[]) => Response;
  // better-call writes the body chunk by chunk, then ends: hold both until the row is stored.
  response.write = ((...args: unknown[]) => {
    keep(args[0]);
    writes.push(args);
    return true;
  }) as Response["write"];
  response.end = ((...args: unknown[]) => {
    keep(args[0]);
    let code: string | null = null;
    try {
      code = (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { code?: unknown })?.code as string | null;
    } catch {
      // Not JSON: keep the status alone.
    }
    const event: Event = {
      ipAddress: request.ip?.slice(0, 64) ?? null,
      userAgent: request.get("user-agent")?.slice(0, 256) ?? null,
      path,
      status: response.statusCode,
      code: typeof code === "string" ? code : null,
    };
    record(auth, event, sendAlert)
      .catch((error: unknown) => {
        console.error("Sign-in log write failed.", error instanceof Error ? error.message : error);
      })
      .finally(() => {
        for (const held of writes) {
          write(...held);
        }
        end(...args);
      });
    return response;
  }) as Response["end"];
}
