import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";

const dir = new URL("../../.github/workflows/", import.meta.url);

/** One job of ci.yml, as text: from its header to the next job's. */
function jobOf(ci: string, name: string) {
  const start = ci.indexOf(`\n  ${name}:\n`);
  assert.ok(start >= 0, `ci.yml has a ${name} job`);
  const rest = ci.slice(start + 1);
  const end = rest.search(/\n {2}[\w-]+:\n/);
  return end < 0 ? rest : rest.slice(0, end + 1);
}

/** A job's steps, each as its text after the `- `. */
const stepsOf = (job: string) => job.split(/^ {6}- /m).slice(1);
const usesOf = (step: string) => step.match(/^(?: {8})?uses: ([^@\s]+)@/m)?.[1];
// Blank and comment lines don't end a YAML mapping, so they go first.
const withOf = (step: string) => step.replace(/^[ \t]*(?:#.*)?\n/gm, "").match(/^ {8}with:\n((?: {10}.*\n)*)/m)?.[1];

test("every workflow step pins its action to a commit, with the release it is in a comment", async () => {
  const files = (await readdir(dir)).filter((name) => name.endsWith(".yml"));
  assert.ok(files.includes("ci.yml"), files.join(", "));
  let seen = 0;
  for (const name of files) {
    for (const [line] of (await readFile(new URL(name, dir), "utf8")).matchAll(/^.*\buses:.*$/gm)) {
      seen++;
      // A tag or a branch can move; a commit can't. Dependabot keeps the comment in step.
      assert.match(line, /^\s*(?:- )?uses: [\w.-]+\/[\w.-]+(?:\/[\w.-]+)*@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, `${name}: ${line.trim()}`);
    }
  }
  assert.ok(seen > 0);
});

test("CI runs the backend's tests, so the Dependabot auto-merge that waits for CI waits for them too", async () => {
  const ci = await readFile(new URL("ci.yml", dir), "utf8");
  assert.match(jobOf(ci, "backend-tests"), /^\s+- run: backend\/gradlew -p backend --no-daemon check$/m);
  const merge = await readFile(new URL("dependabot-automerge.yml", dir), "utf8");
  assert.match(merge, /^\s+workflows: \[CI\]$/m);
});

test("the backend jobs' Gradle cache starts empty when the verification metadata changes", async () => {
  const ci = await readFile(new URL("ci.yml", dir), "utf8");
  for (const name of ["backend-tests", "backend-build"]) {
    const steps = stepsOf(jobOf(ci, name));
    // Neither setup-java's Gradle cache nor setup-gradle's is keyed on the metadata.
    const java = steps.filter((step) => usesOf(step) === "actions/setup-java");
    assert.equal(java.length, 1, name);
    assert.equal(withOf(java[0]), "          distribution: temurin\n          java-version: 25\n", name);
    assert.deepEqual(steps.map(usesOf).filter((uses) => uses?.startsWith("gradle/")), ["gradle/actions/wrapper-validation"], name);
    const caches = steps.filter((step) => usesOf(step)?.startsWith("actions/cache"));
    assert.equal(caches.length, 2, name);
    assert.match(
      withOf(caches[0]) ?? "",
      /^ {10}path: ~\/\.gradle\/wrapper\n {10}key: gradle-wrapper-\$\{\{ runner\.os \}\}-\$\{\{ hashFiles\('backend\/gradle\/wrapper\/gradle-wrapper\.properties'\) \}\}\n$/,
      name,
    );
    const cache = withOf(caches[1])?.match(/^ {10}path: ~\/\.gradle\/caches\n {10}key: (.+)\n {10}restore-keys: (.+)\n$/);
    assert.ok(cache, name);
    const [, key, restore] = cache;
    assert.match(restore, /^gradle-\$\{\{ runner\.os \}\}-\$\{\{ hashFiles\('backend\/gradle\/verification-metadata\.xml'\) \}\}-$/, name);
    assert.ok(key.startsWith(restore) && key.length > restore.length, name);
  }
});

test("the backend jobs keep Gradle's dependency-verification report when they fail", async () => {
  const ci = await readFile(new URL("ci.yml", dir), "utf8");
  const reports = {
    "backend-tests": ["backend/build/reports/tests/", "backend/build/reports/dependency-verification/"],
    "backend-build": ["backend/build/reports/dependency-verification/"],
  };
  for (const [name, expected] of Object.entries(reports)) {
    const steps = stepsOf(jobOf(ci, name));
    const failures = steps.filter((step) => /^ {8}if: failure\(\)$/m.test(step));
    assert.equal(failures.length, 1, name);
    const gradle = steps.findIndex((step) => step.startsWith("run: backend/gradlew "));
    assert.ok(gradle >= 0 && steps.indexOf(failures[0]) > gradle, `${name} uploads after its Gradle step`);
    assert.equal(usesOf(failures[0]), "actions/upload-artifact", name);
    const inputs = withOf(failures[0]) ?? "";
    const list = inputs.match(/^ {10}path: (?:\|\n((?: {12}.*\n)+)|(.+)\n)/m);
    assert.deepEqual((list?.[1] ?? list?.[2] ?? "").trim().split(/\s+/), expected, name);
    assert.match(inputs, /^ {10}if-no-files-found: ignore$/m, name);
    // 0 means the repository's default, up to 90 days.
    assert.match(inputs, /^ {10}retention-days: [1-7]$/m, name);
  }
});

test("the native smoke run's docker run passes by name every setting the fixture's smoke mode sets", async () => {
  const ci = await readFile(new URL("ci.yml", dir), "utf8");
  const step = ci.indexOf("\n      - name: Smoke run against the image\n");
  assert.ok(step >= 0, "ci.yml has the smoke run step");
  const run = ci.slice(ci.indexOf("docker run", step));
  const passed = [...run.matchAll(/(?<=\s)-e ([A-Z][A-Z0-9_]*)(?=\s)/g)].map(([, name]) => name);
  const smoke = await readFile(new URL("../../backend/src/testServer/kotlin/com/gahyki/theweb/fixture/Smoke.kt", import.meta.url), "utf8");
  const env = /\n(\s*)val env = mapOf\(\n([\s\S]*?)\n\1\)\n/.exec(smoke);
  assert.ok(env, "Smoke.kt has its env map");
  const set = [...env[2].matchAll(/^\s+"([A-Z][A-Z0-9_]*)" to /gm)].map(([, name]) => name);
  assert.ok(set.includes("OIDC_SIGNING_KEY") && set.includes("OIDC_CLIENTS"), set.join(", "));
  assert.deepEqual([...passed].sort(), [...set].sort());
});
