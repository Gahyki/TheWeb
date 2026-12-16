import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readUiGroup, UI_GROUPS } from "../../ui-tests/groups.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const playwright = fileURLToPath(new URL("../../node_modules/@playwright/test/cli.js", import.meta.url));

type Suite = {
  title: string;
  specs: { title: string; line: number; tests: { projectName: string }[] }[];
  suites?: Suite[];
};

function testIds(suite: Suite, parents: string[]): string[] {
  const titles = [...parents, suite.title];
  return [
    ...suite.specs.flatMap((spec) =>
      spec.tests.map((run) => [run.projectName, ...titles, spec.title, spec.line].join(" › ")),
    ),
    ...(suite.suites ?? []).flatMap((child) => testIds(child, titles)),
  ];
}

/** Playwright's test list, one entry per test: for `group`, the one CI job's (UI_GROUP); else the whole suite's. */
async function listTests(group?: string): Promise<{ file: string; ids: string[] }[]> {
  // Its own compile cache: in a shared one, a listing can read a source map mid-rewrite and list wrong lines.
  const cache = await mkdtemp(join(tmpdir(), "ui-groups-"));
  const env: NodeJS.ProcessEnv = { ...process.env, PLAYWRIGHT_TRANSFORM_CACHE_DIR: cache };
  delete env.UI_GROUP;
  if (group) {
    env.UI_GROUP = group;
  }
  try {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [playwright, "test", "--list", "--reporter=json"],
      { cwd: root, env, maxBuffer: 64 * 1024 * 1024 },
    );
    const report: { suites: Suite[] } = JSON.parse(stdout);
    return report.suites.map((suite) => ({ file: suite.title, ids: testIds(suite, []) }));
  } finally {
    await rm(cache, { recursive: true, force: true });
  }
}

test("every spec sits in a group folder, none at the root", async () => {
  const files = await readdir(new URL("../../ui-tests/", import.meta.url), { recursive: true });
  const specs = files.filter((file) => file.endsWith(".spec.ts"));
  const inGroup = (file: string, group: string) => file.startsWith(`${group}${sep}`);
  assert.ok(specs.length > 0);
  assert.deepEqual(
    specs.filter((file) => !UI_GROUPS.some((group) => inGroup(file, group))),
    [],
  );
  for (const group of UI_GROUPS) {
    assert.ok(
      specs.some((file) => inGroup(file, group)),
      `ui-tests/${group}/ holds no spec`,
    );
  }
});

test("UI_GROUP unset runs everything, and a name that isn't a group throws", () => {
  assert.equal(readUiGroup(undefined), undefined);
  assert.equal(readUiGroup("navigation"), "navigation");
  for (const value of ["", "Navigation", "toString", "navigation/", "../ui-tests"]) {
    assert.throws(() => readUiGroup(value), /UI_GROUP must be one of/);
  }
});

test("the groups split Playwright's full suite: each test runs in exactly one group, its folder's", async () => {
  const [all, ...groups] = await Promise.all([listTests(), ...UI_GROUPS.map(listTests)]);
  const allIds = all.flatMap((file) => file.ids);
  assert.ok(allIds.length > 0);
  assert.equal(new Set(allIds).size, allIds.length);
  for (const [index, files] of groups.entries()) {
    const group = UI_GROUPS[index];
    assert.ok(files.length > 0, `${group} runs no tests`);
    assert.deepEqual(
      files.map((file) => file.file).filter((file) => !file.startsWith(`${group}/`)),
      [],
      `${group} runs specs from other folders`,
    );
  }
  assert.deepEqual(
    groups
      .flat()
      .flatMap((file) => file.ids)
      .sort(),
    [...allIds].sort(),
  );
});

test("CI runs a job for every group", async () => {
  const ci = await readFile(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  const matrix = ci.match(/^\s*group: \[(.*)\]\s*$/m);
  assert.ok(matrix, "ci.yml has a one-line `group: [...]` matrix");
  assert.deepEqual(
    matrix[1]
      .split(",")
      .map((group) => group.trim())
      .sort(),
    [...UI_GROUPS].sort(),
  );
});
