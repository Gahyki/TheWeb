import assert from "node:assert/strict";
import { test } from "node:test";
import type { Auth } from "../../server/betterAuth.js";
import { REGISTER_BUDGET, SIGN_IN_BUDGET, takeBudget } from "../../server/signInBudget.js";

type Row = { key: string; count: number; lastRequest: number };
type Where = { field: string; value: unknown }[];
const NOW = Date.UTC(2026, 11, 13) + 30_700;
const authWith = (adapter: object) => ({ $context: Promise.resolve({ adapter }) }) as unknown as Auth;

/** A rateLimit table where, once per key, another instance creates the row between this request's reads. */
function racingAuth(race?: "after-update" | "before-create") {
  const rows: Row[] = [];
  const raced = new Set<string>();
  const otherInstance = (key: string) => {
    if (raced.has(key)) {
      return false;
    }
    raced.add(key);
    rows.push({ key, count: 1, lastRequest: 0 });
    return true;
  };
  const adapter = {
    incrementOne: async ({ where }: { where: Where }) => {
      const [key, max] = [where[0].value, where[1].value];
      const row = rows.find((candidate) => candidate.key === key && candidate.count < (max as number));
      if (row) {
        row.count += 1;
        return row;
      }
      if (race === "after-update") {
        otherInstance(key as string);
      }
      return null;
    },
    findMany: async ({ where }: { where: Where }) => rows.filter((row) => row.key === where[0].value),
    create: async ({ data }: { data: Row }) => {
      if (race === "before-create" && otherInstance(data.key)) {
        throw new Error("duplicate key value violates unique constraint");
      }
      rows.push({ ...data });
      return data;
    },
  };
  return { rows, auth: authWith(adapter) };
}

for (const race of ["after-update", "before-create"] as const) {
  test(`counts against a row another instance created ${race === "after-update" ? "after the update" : "first"}`, async () => {
    const { rows, auth } = racingAuth(race);
    assert.equal(await takeBudget(auth, "/sign-in/email", { perMinute: 20, perHour: 40 }, NOW), undefined);
    assert.deepEqual(
      rows.map((row) => row.count),
      [2, 2],
    );
  });
}

test("a budget of 0 refuses every request", async () => {
  const minute = racingAuth();
  assert.equal(await takeBudget(minute.auth, "/sign-in/email", { perMinute: 0, perHour: 5 }, NOW), 30);
  assert.deepEqual(minute.rows, []);
  const hour = racingAuth();
  assert.equal(await takeBudget(hour.auth, "/sign-in/email", { perMinute: 5, perHour: 0 }, NOW), 60 * 60 - 30);
  assert.deepEqual(
    hour.rows.map((row) => row.count),
    [1],
  );
});

/** A rateLimit table whose update always misses and whose read shows `count`; it throws rather than retry forever. */
function missedUpdateAuth(count: number) {
  const calls: string[] = [];
  const adapter = {
    incrementOne: async () => {
      calls.push("incrementOne");
      if (calls.length > 4) {
        throw new Error("retried again");
      }
      return null;
    },
    findMany: async () => {
      calls.push("findMany");
      return [{ count }];
    },
  };
  return { calls, auth: authWith(adapter) };
}

test("a refused request in a full window makes one update and one read", async () => {
  const { calls, auth } = missedUpdateAuth(20);
  assert.equal(await takeBudget(auth, "/sign-in/email", { perMinute: 20, perHour: 40 }, NOW), 30);
  assert.deepEqual(calls, ["incrementOne", "findMany"]);
});

test("a row that shows room after a missed update is tried once more, then refused", async () => {
  const { calls, auth } = missedUpdateAuth(0);
  assert.equal(await takeBudget(auth, "/sign-in/email", { perMinute: 20, perHour: 40 }, NOW), 30);
  assert.deepEqual(calls, ["incrementOne", "findMany", "incrementOne", "findMany"]);
});

test("a create that fails twice in a row is an error", async () => {
  let creates = 0;
  const adapter = {
    incrementOne: async () => null,
    findMany: async () => [],
    create: async ({ data }: { data: unknown }) => {
      creates += 1;
      if (creates <= 2) {
        throw new Error("permission denied");
      }
      return data;
    },
  };
  await assert.rejects(takeBudget(authWith(adapter), "/sign-in/email", { perMinute: 20, perHour: 40 }, NOW), /permission denied/);
  assert.equal(creates, 2);
});

test("each budget counts in its own rows, so registration and sign-in never spend each other", async () => {
  const { rows, auth } = racingAuth();
  const minuteEnd = Date.UTC(2026, 11, 13, 0, 1);
  const hourEnd = Date.UTC(2026, 11, 13, 1);
  assert.equal(await takeBudget(auth, "/register", { perMinute: 1, perHour: 5 }, NOW), undefined);
  assert.equal(await takeBudget(auth, "/register", { perMinute: 1, perHour: 5 }, NOW), 30);
  assert.equal(await takeBudget(auth, "/sign-in/email", { perMinute: 1, perHour: 5 }, NOW), undefined);
  assert.equal(await takeBudget(auth, "/sign-in/email", { perMinute: 1, perHour: 5 }, NOW), 30);
  assert.deepEqual(
    rows.map((row) => [row.key, row.count, row.lastRequest]),
    [
      [`global|/register|minute|${minuteEnd}`, 1, minuteEnd],
      [`global|/register|hour|${hourEnd}`, 1, hourEnd],
      [`global|/sign-in/email|minute|${minuteEnd}`, 1, minuteEnd],
      [`global|/sign-in/email|hour|${hourEnd}`, 1, hourEnd],
    ],
  );
});

test("registration's budget is 10 a minute and 30 an hour; sign-in's stays 20 and 40", () => {
  assert.deepEqual(REGISTER_BUDGET, { perMinute: 10, perHour: 30 });
  assert.deepEqual(SIGN_IN_BUDGET, { perMinute: 20, perHour: 40 });
});
