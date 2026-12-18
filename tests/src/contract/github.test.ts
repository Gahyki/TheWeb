import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import type { ContributionCalendar, FeaturedRepo, GithubSnapshot } from "../../../src/contract/github.js";

/** Example answers of GET /api/github; the backend's GithubTest checks that it answers exactly these. */
const examples: Record<string, unknown> = JSON.parse(await readFile(new URL("../../../contract/github.json", import.meta.url), "utf8"));

type Guard<Type> = (value: unknown) => value is Type;
/**
 * A check for each field of one of the page's types: a field added or renamed there, or no longer
 * nullable, fails to compile here; one the backend sends with another type fails below.
 */
type Shape<Type> = { [Key in keyof Type]-?: Guard<Type[Key]> };

const isString: Guard<string> = (value) => typeof value === "string";
const isNumber: Guard<number> = (value) => typeof value === "number";
const orNull =
  <Type>(guard: Guard<Type>): Guard<Type | null> =>
  (value): value is Type | null =>
    value === null || guard(value);
const listOf =
  <Type>(guard: Guard<Type>): Guard<Type[]> =>
  (value): value is Type[] =>
    Array.isArray(value) && value.every(guard);
/** An object with exactly the shape's keys, each holding what its check takes. */
const shaped =
  <Type>(shape: Shape<Type>): Guard<Type> =>
  (value): value is Type => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return false;
    }
    const fields = value as Record<string, unknown>;
    const checks = Object.entries(shape) as [string, Guard<unknown>][];
    return Object.keys(fields).length === checks.length && checks.every(([key, check]) => key in fields && check(fields[key]));
  };

const REPO: Shape<FeaturedRepo> = {
  name: isString,
  description: orNull(isString),
  stars: isNumber,
  language: orNull(isString),
  url: isString,
};
const CALENDAR: Shape<ContributionCalendar> = { total: isNumber, weeks: listOf(listOf(isNumber)) };
const SNAPSHOT: Shape<GithubSnapshot> = { repos: listOf(shaped(REPO)), contributions: orNull(shaped(CALENDAR)) };

test("the backend's GitHub answers are the page's types, field for field", () => {
  assert.deepEqual(Object.keys(examples), ["withToken", "withoutToken"]);
  for (const [name, body] of Object.entries(examples)) {
    assert.ok(shaped(SNAPSHOT)(body), name);
  }
  // Each nullable field is null somewhere in the examples, so the page's handling of null is what they test.
  const snapshots = Object.values(examples) as GithubSnapshot[];
  const repos = snapshots.flatMap((snapshot) => snapshot.repos);
  assert.ok(repos.some((repo) => repo.description === null) && repos.some((repo) => repo.language === null));
  assert.ok(snapshots.some((snapshot) => snapshot.contributions === null) && snapshots.some((snapshot) => snapshot.contributions !== null));
});
