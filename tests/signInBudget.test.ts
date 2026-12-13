import assert from "node:assert/strict";
import { test } from "node:test";
import type { Auth } from "../server/betterAuth.js";
import { takeSignInBudget } from "../server/signInBudget.js";

type Row = { key: string; count: number; lastRequest: number };
type Where = { field: string; value: unknown }[];
const NOW = Date.UTC(2026, 11, 13) + 30_700;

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
  return { rows, auth: { $context: Promise.resolve({ adapter }) } as unknown as Auth };
}

for (const race of ["after-update", "before-create"] as const) {
  test(`counts against a row another instance created ${race === "after-update" ? "after the update" : "first"}`, async () => {
    const { rows, auth } = racingAuth(race);
    assert.equal(await takeSignInBudget(auth, { perMinute: 20, perDay: 1000 }, NOW), undefined);
    assert.deepEqual(
      rows.map((row) => row.count),
      [2, 2],
    );
  });
}

test("a budget of 0 refuses every request", async () => {
  const minute = racingAuth();
  assert.equal(await takeSignInBudget(minute.auth, { perMinute: 0, perDay: 5 }, NOW), 30);
  assert.deepEqual(minute.rows, []);
  const day = racingAuth();
  assert.equal(await takeSignInBudget(day.auth, { perMinute: 5, perDay: 0 }, NOW), 24 * 60 * 60 - 30);
  assert.deepEqual(
    day.rows.map((row) => row.count),
    [1],
  );
});

test("a refused request in a full window makes one update and one read", async () => {
  const calls: string[] = [];
  const adapter = {
    incrementOne: async () => {
      calls.push("incrementOne");
      return null;
    },
    findMany: async () => {
      calls.push("findMany");
      return [{ count: 20 }];
    },
  };
  const auth = { $context: Promise.resolve({ adapter }) } as unknown as Auth;
  assert.equal(await takeSignInBudget(auth, { perMinute: 20, perDay: 1000 }, NOW), 30);
  assert.deepEqual(calls, ["incrementOne", "findMany"]);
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
  const auth = { $context: Promise.resolve({ adapter }) } as unknown as Auth;
  await assert.rejects(takeSignInBudget(auth, { perMinute: 20, perDay: 1000 }, NOW), /permission denied/);
  assert.equal(creates, 2);
});
