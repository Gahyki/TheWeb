import type { Auth } from "./betterAuth.js";

/** Password checks allowed across every client, so a flood can't use up Hobby's CPU allowance. */
export type SignInBudget = { perMinute: number; perDay: number };
export const SIGN_IN_BUDGET: SignInBudget = { perMinute: 20, perDay: 1000 };

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

type Adapter = Awaited<Auth["$context"]>["adapter"];

/**
 * Takes one slot from a fixed window counted in Better Auth's rateLimit table.
 * `lastRequest` holds the window's end, so Better Auth prunes the row only once it's over.
 */
async function take(adapter: Adapter, key: string, max: number, end: number, retried = false): Promise<boolean> {
  const where = [{ field: "key", value: key }];
  const taken = await adapter.incrementOne({
    model: "rateLimit",
    where: [...where, { field: "count", operator: "lt", value: max }],
    increment: { count: 1 },
  });
  if (taken) {
    return true;
  }
  if ((await adapter.findMany({ model: "rateLimit", where, limit: 1 })).length > 0) {
    return false;
  }
  try {
    await adapter.create({ model: "rateLimit", data: { key, count: 1, lastRequest: end } });
    return true;
  } catch (error) {
    // Another instance created the row first; count against it instead.
    if (retried) {
      throw error;
    }
    return take(adapter, key, max, end, true);
  }
}

/**
 * Spends one password check from the global budget. The day's budget is only
 * spent by checks the minute's cap lets through, so a burst can't drain it.
 */
export async function takeSignInBudget(auth: Auth, budget: SignInBudget, now = Date.now()) {
  const { adapter } = await auth.$context;
  const minute = Math.floor(now / MINUTE);
  const day = Math.floor(now / DAY);
  if (!(await take(adapter, `global|/sign-in/email|minute|${minute}`, budget.perMinute, (minute + 1) * MINUTE))) {
    return { allowed: false, retryAfter: Math.ceil(((minute + 1) * MINUTE - now) / 1000) };
  }
  if (!(await take(adapter, `global|/sign-in/email|day|${day}`, budget.perDay, (day + 1) * DAY))) {
    return { allowed: false, retryAfter: undefined };
  }
  return { allowed: true, retryAfter: undefined };
}
