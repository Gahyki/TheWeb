import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const read = (path: string) => readFile(new URL(`../../${path}`, import.meta.url), "utf8");
const config = await read(".github/dependabot.yml");
const automerge = await read(".github/workflows/dependabot-automerge.yml");

/** One `- package-ecosystem:` entry of dependabot.yml, as text. */
function ecosystem(name: string, directory: string) {
  const entries = config.split(/^ {2}- /m).slice(1);
  const entry = entries.find((text) => text.startsWith(`package-ecosystem: ${name}\n`) && text.includes(`\n    directory: ${directory}\n`));
  assert.ok(entry, `dependabot.yml updates ${name} in ${directory}`);
  return entry;
}

/** The one-line `key: [...]` list of a group in `entry`. */
function groupList(entry: string, group: string, key: string) {
  const body = entry.match(new RegExp(`^ {6}${group}:\\n((?: {8}.*\\n?)+)`, "m"));
  const list = body?.[1].match(new RegExp(`^ {8}${key}: \\[(.*)\\]$`, "m"));
  assert.ok(list, `${group} has a one-line ${key}`);
  return list[1]
    .split(",")
    .map((item) => item.trim().replace(/^"|"$/g, ""))
    .sort();
}

const matches = (patterns: string[], name: string) =>
  patterns.some((pattern) => new RegExp(`^${pattern.replaceAll(".", "\\.").replaceAll("*", ".*")}$`).test(name));

/** Every branch-name test in the auto-merge workflow's `if:`, read from it: a merge needs one to hold. */
const BRANCH_TESTS = (() => {
  const condition = automerge.match(/^ {4}if: >\n((?: {6}.*\n)+)/m)?.[1] ?? "";
  const tests = [...condition.matchAll(/(contains|startsWith)\(github\.event\.workflow_run\.head_branch, '([^']*)'\)/g)].map(
    ([, kind, text]) => ({ kind, text }),
  );
  assert.equal(condition.split("head_branch").length - 1, tests.length, "every use of head_branch in the if: is a contains or startsWith");
  return tests;
})();

const autoMerged = (branch: string) =>
  BRANCH_TESTS.some(({ kind, text }) => (kind === "contains" ? branch.includes(text) : branch.startsWith(text)));

test("the backend's libraries that guard sign-in are in their own Gradle group", async () => {
  const gradle = ecosystem("gradle", "/backend");
  const security = groupList(gradle, "backend-security", "patterns");
  const catalog = await read("backend/gradle/libs.versions.toml");
  const modules = [...catalog.matchAll(/module = "([^"]+)"/g)].map((match) => match[1]);
  const plugins = [...catalog.matchAll(/id = "([^"]+)"/g)].map((match) => match[1]);
  for (const name of ["org.springframework.boot:spring-boot-dependencies", "org.bouncycastle:bcprov-jdk18on", "com.eatthepath:java-otp"]) {
    assert.ok(modules.includes(name), `${name} is in the catalog`);
    assert.ok(matches(security, name), `${name} is in backend-security`);
  }
  assert.ok(plugins.includes("org.springframework.boot"));
  assert.ok(matches(security, "org.springframework.boot"), "the Spring Boot plugin is in backend-security");
  assert.deepEqual(groupList(gradle, "backend", "exclude-patterns"), security);
});

test("the auto-merge workflow never merges a Gradle or Docker update", () => {
  assert.deepEqual(BRANCH_TESTS, [
    { kind: "contains", text: "minor-and-patch" },
    { kind: "startsWith", text: "dependabot/github_actions/" },
  ]);
  for (const [name, directory] of [
    ["gradle", "/backend"],
    ["docker", "/backend"],
  ]) {
    const entry = ecosystem(name, directory);
    const groups = [...entry.matchAll(/^ {6}([\w-]+):$/gm)].map((match) => match[1]);
    assert.ok(groups.length > 0, name);
    for (const group of groups) {
      assert.ok(!autoMerged(`dependabot/${name}${directory}/${group}-0123abcd`), `${name} ${group}`);
    }
  }
  assert.ok(autoMerged("dependabot/npm_and_yarn/minor-and-patch-0123abcd"));
});

test("lean-qr, which draws TOTP secrets, is in its own npm group, which never auto-merges", async () => {
  const npm = ecosystem("npm", "/");
  assert.deepEqual(groupList(npm, "totp-qr", "patterns"), ["lean-qr"]);
  assert.deepEqual(groupList(npm, "minor-and-patch", "exclude-patterns"), ["lean-qr"]);
  for (const branch of ["dependabot/npm_and_yarn/totp-qr-0123abcd", "dependabot/npm_and_yarn/lean-qr-3.0.0"]) {
    assert.ok(!autoMerged(branch), branch);
  }
  const manifest = JSON.parse(await read("package.json"));
  assert.ok(manifest.dependencies["lean-qr"], "the page still draws its QR codes with lean-qr");
});

test("no package of the TypeScript backend is left in package.json", async () => {
  const manifest = JSON.parse(await read("package.json"));
  const names = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
  const backend = ["better-auth", "@better-auth/*", "express", "express-rate-limit", "helmet", "pg", "emailjs", "dotenv", "zod", "@types/express", "@types/pg"];
  assert.deepEqual(names.filter((name) => matches(backend, name)), []);
});
