import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

test("each Start Postgres step pulls the image it runs with three tries, 20 s apart, and fails if all three fail", async () => {
  const ci = await readFile(new URL("ci.yml", dir), "utf8");
  const steps = ["backend-tests", "ui-tests-group", "native-smoke"].flatMap((name) =>
    stepsOf(jobOf(ci, name)).filter((step) => step.startsWith("name: Start Postgres\n")),
  );
  assert.equal(steps.length, 3);
  for (const step of steps) {
    const script = step.match(/^ {8}run: \|\n((?: {10}.*\n)+)/m)?.[1].replace(/^ {10}/gm, "") ?? "";
    assert.ok(script, step);
    for (const failures of [0, 2, 3]) {
      const work = await mkdtemp(join(tmpdir(), "start-postgres-"));
      try {
        // docker notes each call and fails its first pulls; sleep notes its wait; openssl stands in for the password.
        const docker = '#!/bin/sh\necho "$*" >> calls\n[ "$1" = pull ] || exit 0\nleft=$(cat left)\n[ "$left" -eq 0 ] && exit 0\necho $((left - 1)) > left\nexit 1\n';
        await writeFile(join(work, "docker"), docker, { mode: 0o755 });
        await writeFile(join(work, "sleep"), '#!/bin/sh\necho "$1" >> sleeps\n', { mode: 0o755 });
        await writeFile(join(work, "openssl"), "#!/bin/sh\necho stub\n", { mode: 0o755 });
        await writeFile(join(work, "left"), `${failures}\n`);
        // As GitHub runs a step's script.
        const { status } = spawnSync("bash", ["-e", "-c", script], {
          cwd: work,
          env: { ...process.env, PATH: `${work}:${process.env.PATH}`, GITHUB_ENV: join(work, "env") },
        });
        const lines = async (file: string) => (existsSync(join(work, file)) ? (await readFile(join(work, file), "utf8")).split("\n").filter(Boolean) : []);
        const calls = await lines("calls");
        const pulls = calls.filter((call) => call.startsWith("pull "));
        const run = calls.find((call) => call.startsWith("run "));
        const passed = failures < 3;
        assert.deepEqual(
          { status, pulls: pulls.length, sleeps: await lines("sleeps"), ran: run !== undefined },
          { status: passed ? 0 : 1, pulls: passed ? failures + 1 : 3, sleeps: Array(Math.min(failures, 2)).fill("20"), ran: passed },
          `${failures} failures`,
        );
        // The pulls come first and fetch the very image the run starts, and the run doesn't ask the registry again.
        if (passed) {
          assert.equal(calls[pulls.length], run, calls.join("\n"));
          assert.equal(run?.split(" ").at(-1), pulls[0].split(" ").at(-1));
          assert.match(run ?? "", /^run --pull=never /);
        }
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    }
  }
});

test("the UI jobs copy a cached .deb into apt's archive folder only if apt's index lists its sha256, and cache what apt then holds", async () => {
  const ci = await readFile(new URL("ci.yml", dir), "utf8");
  const steps = stepsOf(jobOf(ci, "ui-tests-group"));
  const cacheAt = steps.findIndex((step) => step.startsWith("name: Cache Playwright's system packages\n"));
  const installAt = steps.findIndex((step) => /^ {10}npx playwright install chromium --with-deps$/m.test(step));
  assert.ok(cacheAt >= 0 && installAt > cacheAt, "the cache step comes before the install");
  assert.equal(usesOf(steps[cacheAt]), "actions/cache");
  const inputs = withOf(steps[cacheAt])?.match(/^ {10}path: ~\/(\S+)\n {10}key: (.+)\n {10}restore-keys: (.+)\n$/);
  assert.ok(inputs, steps[cacheAt]);
  const [, path, key, restore] = inputs;
  assert.ok(key.startsWith(restore) && key.length > restore.length, `${restore} is a prefix of ${key}`);
  const script = steps[installAt].match(/^ {8}run: \|\n((?: {10}.*\n)+)/m)?.[1].replace(/^ {10}/gm, "") ?? "";
  assert.ok(script.includes("/var/cache/apt/archives"), script);
  const work = await mkdtemp(join(tmpdir(), "playwright-debs-"));
  try {
    await mkdir(join(work, "bin"));
    await mkdir(join(work, "mirror"));
    const sha256 = (body: string) => createHash("sha256").update(body).digest("hex");
    // The mirror's files under the names apt gives them (an epoch's colon as %3a, an amd64v3 file listed as amd64), each in apt's index with its sha256.
    const mirror = {
      "fonts-kept_1%3a2.0-1_all.deb": ["fonts-kept=1:2.0-1", "kept\n"],
      "libvariant_2.0-1_amd64v3.deb": ["libvariant=2.0-1", "variant\n"],
      "libchanged_3.1-2_amd64.deb": ["libchanged=3.1-2", "changed\n"],
      "libnew_1.4-1_amd64.deb": ["libnew=1.4-1", "new 1.4-1\n"],
      "libold_1.0-2_amd64.deb": ["libold=1.0-2", "old 1.0-2\n"],
    };
    for (const [name, [, body]] of Object.entries(mirror)) await writeFile(join(work, "mirror", name), body);
    await writeFile(join(work, "index"), Object.values(mirror).map(([id, body]) => `${id} ${sha256(body)}\n`).join(""));
    const stubs = {
      sudo: '#!/bin/sh\nexec "$@"\n',
      "apt-get": '#!/bin/sh\necho "apt-get $*" >> "$RUN/calls"\n',
      "apt-cache": '#!/bin/sh\necho "apt-cache $*" >> "$RUN/calls"\nwhile read -r id sha; do [ "$id" = "$2" ] && echo "SHA256: $sha"; done < "$WORK/index"\n',
      // apt reuses what its archive folder holds and fetches the rest from the mirror.
      npx: '#!/bin/sh\necho "npx $*" >> "$RUN/calls"\nls "$ARCHIVES" > "$RUN/reused"\ncd "$WORK/mirror" && for file in *; do [ -e "$ARCHIVES/$file" ] || cp "$file" "$ARCHIVES/"; done\n',
    };
    for (const [name, body] of Object.entries(stubs)) await writeFile(join(work, "bin", name), body, { mode: 0o755 });
    // As GitHub runs a step's script, with apt's archive folder moved into the run's directory; restored is the cache's files, if any.
    const install = async (name: string, restored?: Record<string, string>) => {
      const run = join(work, name);
      const home = join(run, "home");
      const archives = join(run, "archives");
      await mkdir(home, { recursive: true });
      await mkdir(archives);
      if (restored) await mkdir(join(home, path), { recursive: true });
      for (const [file, body] of Object.entries(restored ?? {})) await writeFile(join(home, path, file), body);
      const { status, stdout, stderr } = spawnSync("bash", ["-e", "-c", script.replaceAll("/var/cache/apt/archives", archives)], {
        cwd: run,
        encoding: "utf8",
        env: { ...process.env, HOME: home, WORK: work, RUN: run, ARCHIVES: archives, PATH: `${join(work, "bin")}:${process.env.PATH}` },
      });
      assert.equal(status, 0, `${name}: ${stderr}`);
      const lines = async (file: string) => (await readFile(join(run, file), "utf8")).split("\n").filter(Boolean);
      const calls = await lines("calls");
      const cached = join(home, path);
      const saved = Object.fromEntries(await Promise.all((await readdir(cached)).map(async (file) => [file, await readFile(join(cached, file), "utf8")])));
      return { calls, reused: await lines("reused"), dropped: stdout.split("\n").filter((line) => line.startsWith("Dropped ")), saved };
    };
    // The cache ends up with what apt held after the install: the kept file and the mirror's copies, nothing restored that it dropped.
    const fetched = Object.fromEntries(Object.entries(mirror).map(([name, [, body]]) => [name, body]));
    // Restored: intact files (one named amd64v3), one changed in place with its size kept, and a version the index no longer lists.
    const warm = await install("warm", {
      "fonts-kept_1%3a2.0-1_all.deb": "kept\n",
      "libvariant_2.0-1_amd64v3.deb": "variant\n",
      "libchanged_3.1-2_amd64.deb": "chanGed\n",
      "libold_1.0-1_amd64.deb": "old 1.0-1\n",
    });
    const update = warm.calls.indexOf("apt-get update -qq");
    const checks = warm.calls.flatMap((call, at) => (call.startsWith("apt-cache show ") ? [at] : []));
    const npxAt = warm.calls.indexOf("npx playwright install chromium --with-deps");
    // The index is fresh before the check, and each file is checked before the install.
    assert.ok(update >= 0 && checks.length === 4 && checks.every((at) => update < at && at < npxAt), warm.calls.join("\n"));
    assert.deepEqual(
      { reused: warm.reused, dropped: warm.dropped, saved: warm.saved },
      {
        reused: ["fonts-kept_1%3a2.0-1_all.deb", "libvariant_2.0-1_amd64v3.deb"],
        dropped: ["Dropped libchanged_3.1-2_amd64.deb: not the file apt's index lists", "Dropped libold_1.0-1_amd64.deb: not the file apt's index lists"],
        saved: fetched,
      },
    );
    // A cold cache, as on a key's first run: actions/cache restores nothing, not even the folder.
    assert.deepEqual(await install("cold"), {
      calls: ["apt-get update -qq", "npx playwright install chromium --with-deps"],
      reused: [],
      dropped: [],
      saved: fetched,
    });
  } finally {
    await rm(work, { recursive: true, force: true });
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
