import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const read = (path: string) => readFile(new URL(`../../${path}`, import.meta.url), "utf8");

test("Gradle's dependency verification stays on: the metadata checks metadata and signatures, and nothing turns it down", async () => {
  // Gradle turns verification off when this file is missing.
  const metadata = await read("backend/gradle/verification-metadata.xml");
  const config = metadata.match(/<configuration>([\s\S]*?)<\/configuration>/)?.[1] ?? "";
  assert.match(config, /^\s*<verify-metadata>true<\/verify-metadata>$/m);
  assert.match(config, /^\s*<verify-signatures>true<\/verify-signatures>$/m);
  const properties = (await read("backend/gradle.properties")).split("\n").filter((line) => /verification/i.test(line));
  assert.ok(properties.every((line) => line === "org.gradle.dependency.verification=strict"), properties.join("\n"));
  for (const path of [".github/workflows/ci.yml", "backend/Dockerfile"]) {
    const text = (await read(path)).replaceAll("\\\n", " ");
    assert.ok(!text.includes("org.gradle.dependency.verification"), path);
    const calls = [...text.matchAll(/gradlew\b[^\n&|;]*/g)].map(([call]) => call);
    assert.ok(calls.length > 0, path);
    for (const call of calls) assert.doesNotMatch(call, /\s(?:-F|--dependency-verification)/, `${path}: ${call}`);
  }
});
