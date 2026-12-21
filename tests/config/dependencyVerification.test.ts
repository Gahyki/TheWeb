import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const read = (path: string) => readFile(new URL(`../../${path}`, import.meta.url), "utf8");

test("Gradle's dependency verification stays on: both checks on in the metadata, no trusted artifacts, and none of the known switches in the build scripts, gradle.properties, ci.yml or the Dockerfile", async () => {
  // Gradle turns verification off when this file is missing.
  const metadata = await read("backend/gradle/verification-metadata.xml");
  const config = metadata.match(/<configuration>([\s\S]*?)<\/configuration>/)?.[1] ?? "";
  assert.match(config, /^\s*<verify-metadata>true<\/verify-metadata>$/m);
  assert.match(config, /^\s*<verify-signatures>true<\/verify-signatures>$/m);
  // A later copy of either flag wins.
  assert.equal(config.match(/<verify-(?:metadata|signatures)\b/g)?.length, 2);
  assert.doesNotMatch(metadata, /<trusted-artifacts|<trust\b/);
  for (const path of ["backend/build.gradle.kts", "backend/settings.gradle.kts"]) {
    assert.ok(!(await read(path)).includes("disableDependencyVerification"), path);
  }
  const mode = /^\s*(?:systemProp\.)?org\.gradle\.dependency\.verification(?:[\s=:]|$)/;
  const properties = (await read("backend/gradle.properties")).split("\n").filter((line) => mode.test(line));
  assert.ok(properties.every((line) => line === "org.gradle.dependency.verification=strict"), properties.join("\n"));
  for (const path of [".github/workflows/ci.yml", "backend/Dockerfile"]) {
    const text = (await read(path)).replaceAll("\\\n", " ");
    // The .console setting only prints each failure's reason.
    assert.doesNotMatch(text, /org\.gradle\.dependency\.verification(?!\.console)/, path);
    assert.doesNotMatch(text, /\binit\.(?:d\b|gradle)/, path);
    const calls = [...text.matchAll(/gradlew\b[^\n&|;]*/g)].map(([call]) => call);
    assert.ok(calls.length > 0, path);
    // Writing the metadata or exporting keys replaces verification for that run.
    const flags = /\s(?:-[FIM]|--dependency-verification|--init-script|--write-verification-metadata|--export-keys)/;
    for (const call of calls) assert.doesNotMatch(call, flags, `${path}: ${call}`);
  }
});
