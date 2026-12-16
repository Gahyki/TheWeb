import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { globSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const testFiles = readdirSync(join(root, "tests"), { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".test.ts"));

test("npm test runs every test file in tests/", () => {
  const { scripts } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  // npm runs the script with sh, and Node expands each pattern sh leaves as it is. Join a flag's value with = so it matches no file.
  const [command, ...words] = execFileSync("sh", ["-c", `printf '%s\\n' ${scripts.test}`], { cwd: root, encoding: "utf8" }).trim().split("\n");
  assert.ok(command === "tsx" && words.includes("--test"), "npm test is `tsx --test <files>`");
  assert.deepEqual(globSync(words, { cwd: root }).sort(), testFiles.map((file) => join("tests", file)).sort());
});

test("every test file sits in tests/config/ or in a folder named like its source folder, none at the root", () => {
  const stray = testFiles.filter((file) => {
    const folder = dirname(file);
    return folder !== "config" && (folder === "." || !statSync(join(root, folder), { throwIfNoEntry: false })?.isDirectory());
  });
  assert.deepEqual(stray, []);
});
