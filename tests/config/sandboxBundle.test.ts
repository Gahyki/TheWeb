import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build, type Rolldown } from "vite";

const root = fileURLToPath(new URL("../..", import.meta.url));
const RESUME_LIBRARIES = ["three", "gsap", "@react-three", "postprocessing", "zustand", "tailwindcss", "@tailwindcss"];

/** Every file a build writes, built in memory. */
async function outputOf(configFile?: string): Promise<(Rolldown.OutputChunk | Rolldown.OutputAsset)[]> {
  const result = await build({
    root: configFile ? undefined : root,
    configFile: configFile ? fileURLToPath(new URL(configFile, new URL("../..", import.meta.url))) : undefined,
    logLevel: "silent",
    build: { write: false },
  });
  if (!Array.isArray(result) && !("output" in result)) {
    throw new Error("expected a one-off build, not a watcher");
  }
  return (Array.isArray(result) ? result : [result]).flatMap((output) => output.output);
}

const modulesOf = (files: (Rolldown.OutputChunk | Rolldown.OutputAsset)[]) =>
  files.flatMap((file) => (file.type === "chunk" ? file.moduleIds : []));

test("the sandbox builds to its own page and sandbox-assets/, with nothing from the resume", async () => {
  const files = await outputOf("vite.sandbox.config.ts");
  const names = files.map((file) => file.fileName);
  assert.ok(names.includes("index.html"));
  assert.ok(names.some((name) => /^sandbox-assets\/index-[\w-]+\.js$/.test(name)));
  assert.deepEqual(
    names.filter((name) => name !== "index.html" && !name.startsWith("sandbox-assets/")),
    [],
  );
  // The gate serves only these (GateBuild's ASSET_NAME and typeOf): any other file would be a silent 404 there.
  assert.deepEqual(
    names.filter((name) => name.startsWith("sandbox-assets/") && !/^sandbox-assets\/[A-Za-z0-9][A-Za-z0-9._-]*\.(js|css)$/.test(name)),
    [],
  );
  const modules = modulesOf(files);
  assert.ok(modules.some((id) => id.startsWith(`${root}sandbox/`)));
  // The shared contract (src/contract/, no imports) is the only part of src/ it may take.
  assert.deepEqual(
    modules.filter((id) => id.startsWith(`${root}src/`) && !id.startsWith(`${root}src/contract/`)),
    [],
  );
  assert.deepEqual(
    modules.filter((id) => RESUME_LIBRARIES.some((pkg) => id.includes(`/node_modules/${pkg}/`))),
    [],
  );
});

test("the resume's build has no sandbox file or module", async () => {
  const files = await outputOf();
  assert.ok(files.some((file) => file.fileName === "index.html"));
  assert.deepEqual(
    files.map((file) => file.fileName).filter((name) => name.startsWith("sandbox-assets/") || name.includes("sandbox")),
    [],
  );
  assert.deepEqual(
    modulesOf(files).filter((id) => id.startsWith(`${root}sandbox/`)),
    [],
  );
});
