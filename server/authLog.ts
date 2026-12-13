import { setTimeout as delay } from "node:timers/promises";
import { normalizeIP } from "@better-auth/core/utils/ip";
import { TWO_FACTOR_ERROR_CODES } from "better-auth/plugins/two-factor";
import type { Request, Response } from "express";
import { type Auth, SECOND_FACTOR_PATHS } from "./betterAuth.js";
import { takeSlot } from "./signInBudget.js";

const HOUR = 60 * 60_000;
const RETENTION = 90 * 24 * HOUR;
const ALERT_WAIT = 3_000;
/** Past this many new counted rows in an hour, clients share one row per answer. */
const COUNTED_ROWS_PER_HOUR = 50;
const LOGGED_PATHS: ReadonlySet<string> = new Set(["/sign-in/email", ...SECOND_FACTOR_PATHS]);
const WRONG_CODE: ReadonlySet<string> = new Set(
  (
    ["INVALID_CODE", "INVALID_BACKUP_CODE", "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE", "ACCOUNT_TEMPORARILY_LOCKED"] as const
  ).map((key) => TWO_FACTOR_ERROR_CODES[key].code),
);

export type SendAlert = (subject: string, text: string) => Promise<void>;

type Adapter = Awaited<Auth["$context"]>["adapter"];
type AuthEvent = { ipAddress: string | null; userAgent: string | null; path: string; status: number; code: string | null };

/** Own row for each sign-in answer but a 429, and each correct, wrong or locked-out code; the rest are counted. */
function ownRow(event: AuthEvent) {
  if (event.path === "/sign-in/email") {
    return event.status !== 429;
  }
  return event.status === 200 || WRONG_CODE.has(event.code ?? "");
}

const addOne = (adapter: Adapter, bucket: string) =>
  adapter.incrementOne({ model: "authEvent", where: [{ field: "bucket", value: bucket }], increment: { count: 1 } });

/** Creates the bucket's row, or counts against it if another instance created it first. */
async function createCounted(adapter: Adapter, bucket: string, row: AuthEvent, now: number) {
  try {
    await adapter.create({ model: "authEvent", data: { ...row, createdAt: new Date(now), bucket, count: 1 } });
  } catch (error) {
    if (!(await addOne(adapter, bucket))) {
      throw error;
    }
  }
}

async function countRefused(adapter: Adapter, event: AuthEvent, now: number) {
  const hour = Math.floor(now / HOUR);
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

/** Writes the row; the hour's first wrong code claims a unique bucket, so codes sent at once mail only once. */
async function store(adapter: Adapter, event: AuthEvent, now: number) {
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

function alertFor(event: AuthEvent, now: number, firstWrongCode: boolean) {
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
        `A wrong or locked-out code was sent at ${when} from ${from}. It only gets that far after a correct password or with a live session.` +
        " Later ones this hour send no email; the sign-in log has them. If that wasn't you, follow Recovery in docs/owner-sign-in.md.",
    };
  }
}

async function record(auth: Auth, event: AuthEvent, sendAlert: SendAlert | undefined) {
  const { adapter } = await auth.$context;
  const now = Date.now();
  if (!ownRow(event)) {
    await countRefused(adapter, event, now);
    return;
  }
  const firstWrongCode = await store(adapter, event, now);
  const mail = alertFor(event, now, firstWrongCode);
  if (mail && sendAlert) {
    const sent = sendAlert(mail.subject, mail.text).catch((error: unknown) => {
      console.error("Sign-in alert failed.", error instanceof Error ? error.message : error);
    });
    // A slow mail server holds the answer this long at most.
    if ((await Promise.race([sent, delay(ALERT_WAIT, "late", { ref: false })])) === "late") {
      console.error("Sign-in alert still sending after 3 s.");
    }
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
    const event: AuthEvent = {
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
