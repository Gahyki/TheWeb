import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const config = await readFile(new URL("../../.github/dependabot.yml", import.meta.url), "utf8");

/** The one-line `key: [...]` list of an npm group. */
function groupList(group: string, key: string) {
  const body = config.match(new RegExp(`^ {6}${group}:\\n((?: {8}.*\\n)+)`, "m"));
  const list = body?.[1].match(new RegExp(`^ {8}${key}: \\[(.*)\\]$`, "m"));
  assert.ok(list, `${group} has a one-line ${key}`);
  return list[1]
    .split(",")
    .map((item) => item.trim().replace(/^"|"$/g, ""))
    .sort();
}

test("every auth package is kept out of the auto-merged group", () => {
  assert.deepEqual(groupList("minor-and-patch", "exclude-patterns"), groupList("auth", "patterns"));
});

test("every Better Auth and pg package in package.json is in the auth group", async () => {
  const manifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
  const names = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
  // Package names use only letters, digits, "@", "/", ".", "-" and "_".
  const patterns = groupList("auth", "patterns").map(
    (pattern) => new RegExp(`^${pattern.replaceAll(".", "\\.").replaceAll("*", ".*")}$`),
  );
  const auth = names.filter((name) => /better-auth/.test(name) || name === "pg");
  assert.ok(auth.length > 0);
  for (const name of auth) {
    assert.ok(patterns.some((pattern) => pattern.test(name)), `${name} is in the auth group`);
  }
});

test("@better-auth/utils is the version better-auth pins, so one copy is installed", async () => {
  const utils = "@better-auth/utils";
  const manifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
  const { packages } = JSON.parse(await readFile(new URL("../../package-lock.json", import.meta.url), "utf8"));
  const pinned = packages["node_modules/better-auth"].dependencies[utils];
  assert.equal(manifest.dependencies[utils], pinned, `set ${utils} in package.json to ${pinned}, better-auth's version`);
  assert.deepEqual(
    Object.keys(packages).filter((path) => path.endsWith(`node_modules/${utils}`)),
    [`node_modules/${utils}`],
  );
});
