import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const config = await readFile(new URL("../.github/dependabot.yml", import.meta.url), "utf8");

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
