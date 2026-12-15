import type { Auth, AuthAdapter } from "./betterAuth.js";

/** Requests allowed across every client, so a flood can't run enough password checks to use up Hobby's CPU allowance. */
export type SignInBudget = { perMinute: number; perHour: number };
export const SIGN_IN_BUDGET: SignInBudget = { perMinute: 20, perHour: 40 };
/** One count for the three registration steps, apart from sign-in's. */
export const REGISTER_BUDGET: SignInBudget = { perMinute: 10, perHour: 30 };

const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;

/**
 * Takes one slot from a fixed window counted in Better Auth's rateLimit table.
 * `lastRequest` holds the window's end, so Better Auth prunes the row only once it's over.
 */
export async function takeSlot(adapter: AuthAdapter, key: string, max: number, end: number, retried = false): Promise<boolean> {
  if (max < 1) {
    return false;
  }
  const where = [{ field: "key", value: key }];
  const taken = await adapter.incrementOne({
    model: "rateLimit",
    where: [...where, { field: "count", operator: "lt", value: max }],
    increment: { count: 1 },
  });
  if (taken) {
    return true;
  }
  const [row] = await adapter.findMany<{ count: number }>({ model: "rateLimit", where, limit: 1 });
  if (row) {
    // Another instance may have created the row since the update; count against it if it has room.
    return !retried && row.count < max && takeSlot(adapter, key, max, end, true);
  }
  try {
    await adapter.create({ model: "rateLimit", data: { key, count: 1, lastRequest: end } });
    return true;
  } catch (error) {
    // Another instance created the row first; count against it instead.
    if (retried) {
      throw error;
    }
    return takeSlot(adapter, key, max, end, true);
  }
}

/**
 * Spends one request from the global budget `name`, and returns undefined, or
 * the seconds until the refusing window ends. The hour's budget is only spent by
 * requests the minute's cap lets through, so a burst can't drain it.
 */
export async function takeBudget(auth: Auth, name: string, budget: SignInBudget, now = Date.now()) {
  const { adapter } = await auth.$context;
  const minuteEnd = (Math.floor(now / MINUTE) + 1) * MINUTE;
  const hourEnd = (Math.floor(now / HOUR) + 1) * HOUR;
  const wait = (end: number) => Math.ceil((end - now) / 1000);
  if (!(await takeSlot(adapter, `global|${name}|minute|${minuteEnd}`, budget.perMinute, minuteEnd))) {
    return wait(minuteEnd);
  }
  if (!(await takeSlot(adapter, `global|${name}|hour|${hourEnd}`, budget.perHour, hourEnd))) {
    return wait(hourEnd);
  }
  return undefined;
}

export const takeSignInBudget = (auth: Auth, budget: SignInBudget, now = Date.now()) =>
  takeBudget(auth, "/sign-in/email", budget, now);
