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
  const files = scripts.test.match(/^tsx --test (.+)$/)?.[1];
  assert.ok(files, "npm test is `tsx --test <files>`");
  // npm runs the script with sh, and Node expands each pattern sh leaves as it is.
  const words = execFileSync("sh", ["-c", `printf '%s\\n' ${files}`], { cwd: root, encoding: "utf8" });
  assert.deepEqual(globSync(words.trim().split("\n"), { cwd: root }).sort(), testFiles.map((file) => join("tests", file)).sort());
});

test("every test file sits in tests/config/ or in a folder named like its source folder, none at the root", () => {
  const stray = testFiles.filter((file) => {
    const folder = dirname(file);
    return folder !== "config" && (folder === "." || !statSync(join(root, folder), { throwIfNoEntry: false })?.isDirectory());
  });
  assert.deepEqual(stray, []);
});
