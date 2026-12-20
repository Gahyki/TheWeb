import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";

const dir = new URL("../../.github/workflows/", import.meta.url);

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
  const start = ci.indexOf("\n  backend-tests:\n");
  assert.ok(start >= 0, "ci.yml has a backend-tests job");
  const job = ci.slice(start, ci.indexOf("\n\n  ", start + 1));
  assert.match(job, /^\s+- run: backend\/gradlew -p backend --no-daemon check$/m);
  const merge = await readFile(new URL("dependabot-automerge.yml", dir), "utf8");
  assert.match(merge, /^\s+workflows: \[CI\]$/m);
});

test("the backend jobs' Gradle cache starts empty when the verification metadata changes", async () => {
  const ci = await readFile(new URL("ci.yml", dir), "utf8");
  for (const name of ["backend-tests", "backend-build"]) {
    const start = ci.indexOf(`\n  ${name}:\n`);
    assert.ok(start >= 0, `ci.yml has a ${name} job`);
    const job = ci.slice(start, ci.indexOf("\n\n  ", start + 1));
    assert.doesNotMatch(job, /cache: gradle/, name);
    // setup-java cached the JDK along with Gradle; it still does.
    assert.match(job, /^\s+cache-jdk: true$/m, name);
    const restore = job.match(/^\s+restore-keys: (.+)$/m)?.[1] ?? "";
    assert.match(restore, /^gradle-\$\{\{ runner\.os \}\}-\$\{\{ hashFiles\('backend\/gradle\/verification-metadata\.xml'\) \}\}-$/, name);
    assert.ok(job.includes(`key: ${restore}$`), name);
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
