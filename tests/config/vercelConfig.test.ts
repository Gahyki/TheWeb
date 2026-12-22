import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { resolveConfig } from "vite";
import { HOST_PAIRS, holdsOn, type ServiceDestination, vercelDestination, vercelSource } from "../../src/hosts.js";
import { ROUTE_PATHS } from "../../src/router.js";
import { cspDirectives } from "../helpers/csp.js";

type Condition = { type: string; value: { eq: string } };
type Conditional = { has?: Condition[]; missing?: Condition[] };
type Header = Conditional & { source: string; headers: { key: string; value: string }[] };
type Rewrite<Destination> = Conditional & { source: string; destination: Destination };
type VercelConfig = {
  $schema: string;
  services: {
    web: {
      root: string;
      framework: string;
      installCommand: string;
      buildCommand: string;
      outputDirectory: string;
      rewrites: Rewrite<string>[];
      headers: Header[];
    };
    api: { root: string; runtime: string; entrypoint: string };
  };
  redirects: (Conditional & { source: string; destination: string; permanent: boolean })[];
  rewrites: Rewrite<ServiceDestination>[];
};
type AppContract = { siteCsp: string; buildDirs: { appDir: string }; appPages: { href: string }[] };

const read = async (path: string) => readFile(new URL(`../../${path}`, import.meta.url), "utf8");
const vercel: VercelConfig = JSON.parse(await read("vercel.json"));
const app: AppContract = JSON.parse(await read("contract/app.json"));
const { web } = vercel.services;
const { site: SITE, app: APP } = HOST_PAIRS[0];
const PREVIEW = "theweb-git-main-gahyki.vercel.app";

/** What dist/ holds after a build: index.html, public/'s files, and hashed files under assets/ (here, made-up names). */
const PUBLIC_FILES = (await readdir(new URL("../../public/", import.meta.url))).map((name) => `/${name}`);
const BUILT_FILES = ["/assets/index-a1.js", "/assets/index-b2.css", "/assets/three-vendor-c3.js"];
const isStatic = (path: string) => path === "/index.html" || PUBLIC_FILES.includes(path) || BUILT_FILES.includes(path);

/** Whether a rule's conditions, all on the host, hold on `host`: src/hosts.ts's holdsOn, which `vite preview` and the UI tests use too. */
const appliesTo = (rule: Conditional, host: string) => {
  for (const condition of [...(rule.has ?? []), ...(rule.missing ?? [])]) {
    assert.equal(condition.type, "host", "the model reads only host conditions");
  }
  return holdsOn(rule, host);
};

type Outcome = { file: string } | { service: "api" } | { redirect: number; location: string } | { status: 404 };

/**
 * vercel.json in services mode: the top-level redirects, then the first top-level rewrite that matches, which
 * routes into a service for good (no fallback to later rules; nothing matching is a 404). The api service
 * sees the request's own path, and vercel.json adds no headers to its answers. Inside web: its header rules,
 * then the filesystem (dist/, with index.html for "/"), then its first matching rewrite, else its 404.
 * `headers` are vercel.json's keys only, and `values` what it sets them to.
 */
function serve(host: string, path: string): { outcome: Outcome; headers: string[]; values: Record<string, string> } {
  const none = { headers: [], values: {} };
  for (const redirect of vercel.redirects) {
    const location = vercelDestination(redirect, path);
    if (location !== null && appliesTo(redirect, host)) {
      return { outcome: { redirect: redirect.permanent ? 308 : 307, location }, ...none };
    }
  }
  const rewrite = vercel.rewrites.find((candidate) => appliesTo(candidate, host) && vercelDestination(candidate, path) !== null);
  if (!rewrite) {
    return { outcome: { status: 404 }, ...none };
  }
  if (rewrite.destination.service === "api") {
    return { outcome: { service: "api" }, ...none };
  }
  assert.equal(rewrite.destination.service, "web");
  const set = web.headers.filter((rule) => vercelSource(rule.source).test(path) && appliesTo(rule, host)).flatMap((rule) => rule.headers);
  const headers = set.map((header) => header.key);
  const values = Object.fromEntries(set.map((header) => [header.key, header.value]));
  const file = path === "/" ? "/index.html" : path;
  if (isStatic(file)) {
    return { outcome: { file }, headers, values };
  }
  const inner = web.rewrites.find((candidate) => appliesTo(candidate, host) && vercelDestination(candidate, path) !== null);
  const target = inner && vercelDestination(inner, path);
  return { outcome: target && isStatic(target) ? { file: target } : { status: 404 }, headers, values };
}

const RESUME = { file: "/index.html" };
const API = { service: "api" };
const NOT_FOUND = { status: 404 };
const RESUME_PATHS = ["/system", "/experience", "/thinking", "/github", "/contact", "/home"];
const ANY_OTHER = ["/nope", "/contact/", "/sign-in/", "/SIGN-IN", "/apiary", "/other-assets/index-a1.js", "/index"];
const PUBLIC_API = ["/api", "/api/contact", "/api/github", "/api/age", "/api/health"];
const SIGN_IN_API = ["/api/auth/sign-in/email", "/api/auth/get-session", "/api/auth/register/check", "/api/me"];
const OIDC_API = [
  "/api/oauth2/.well-known/openid-configuration",
  "/api/oauth2/jwks",
  "/api/oauth2/authorize",
  "/api/oauth2/token",
  "/api/oauth2/userinfo",
  "/api/oauth2/revoke",
];
const STATIC_FILES = ["/assets/index-a1.js", "/favicon.svg", "/robots.txt"];

/** The keys serve() reads. Vercel acts on others it would skip (trailingSlash, statusCode, methods), so those fail here. */
const MODELED = {
  top: ["$schema", "services", "redirects", "rewrites"],
  services: ["web", "api"],
  web: ["root", "framework", "installCommand", "buildCommand", "outputDirectory", "rewrites", "headers"],
  api: ["root", "runtime", "entrypoint"],
  redirects: ["source", "has", "missing", "destination", "permanent"],
  rewrites: ["source", "has", "missing", "destination"],
  headers: ["source", "has", "missing", "headers"],
};
const keysOutside = (value: object, known: string[]) => Object.keys(value).filter((key) => !known.includes(key));

test("vercel.json has only the fields the model reads", () => {
  assert.deepEqual(keysOutside(vercel, MODELED.top), []);
  assert.deepEqual(keysOutside(vercel.services, MODELED.services), []);
  assert.deepEqual(keysOutside(web, MODELED.web), []);
  assert.deepEqual(keysOutside(vercel.services.api, MODELED.api), []);
  for (const [name, rules, known] of [
    ["redirects", vercel.redirects, MODELED.redirects],
    ["rewrites", vercel.rewrites, MODELED.rewrites],
    ["web rewrites", web.rewrites, MODELED.rewrites],
    ["web headers", web.headers, MODELED.headers],
  ] as const) {
    for (const rule of rules) {
      assert.deepEqual(keysOutside(rule, known), [], `${name} ${JSON.stringify(rule)}`);
    }
  }
  for (const rewrite of vercel.rewrites) {
    assert.deepEqual(keysOutside(rewrite.destination, ["service"]), [], JSON.stringify(rewrite));
    assert.ok(rewrite.destination.service in vercel.services, JSON.stringify(rewrite));
  }
  for (const rewrite of web.rewrites) {
    assert.equal(typeof rewrite.destination, "string");
  }
});

test("the model's filesystem is the build's: public/ holds only what /sign-in needs", () => {
  assert.deepEqual([...PUBLIC_FILES].sort(), ["/favicon.svg", "/robots.txt"]);
});

for (const host of [SITE, PREVIEW]) {
  test(`${host} serves the resume from web, and has no sign-in API`, () => {
    for (const path of ["/", "/index.html", ...STATIC_FILES]) {
      assert.deepEqual(serve(host, path).outcome, { file: path === "/" ? "/index.html" : path }, path);
    }
    for (const path of [...RESUME_PATHS, ...ANY_OTHER, "/assets/"]) {
      assert.deepEqual(serve(host, path).outcome, RESUME, path);
    }
    for (const path of PUBLIC_API) {
      assert.deepEqual(serve(host, path).outcome, API, path);
    }
    // web's fallback skips /api, so these get its 404, as the static site gave before.
    for (const path of [...SIGN_IN_API, "/api/x", "/api/assets/x.js", "/api/health/"]) {
      assert.deepEqual(serve(host, path).outcome, NOT_FOUND, path);
    }
    for (const path of ["/", "/sign-in", "/system", "/assets/index-a1.js", "/nope"]) {
      assert.ok(!serve(host, path).headers.includes("X-Robots-Tag"), path);
    }
  });
}

test(`${SITE} sends /sign-in to the app host's /sign-in; a preview keeps it, as the page does`, () => {
  assert.deepEqual(serve(SITE, "/sign-in").outcome, { redirect: 307, location: `https://${APP}/sign-in` });
  assert.deepEqual(serve(PREVIEW, "/sign-in").outcome, RESUME);
});

test("/void, where the sign-in used to be, and /sandbox and its files, where the sandbox was, get what any other path gets on every host", () => {
  for (const host of [SITE, APP, PREVIEW]) {
    for (const path of ["/void", "/sandbox", "/sandbox/", "/sandbox-assets/index-a1.js"]) {
      assert.deepEqual(serve(host, path), serve(host, "/nope"), `${host}${path}`);
    }
  }
  assert.deepEqual(serve(SITE, "/void").outcome, RESUME);
  assert.deepEqual(serve(APP, "/void").outcome, API);
});

test(`${APP} sends every path but /sign-in, the files /sign-in needs and its unknown /api paths to the api service's gate`, () => {
  const pagesHere = app.appPages.map((page) => page.href).filter((href) => href.startsWith("/"));
  for (const path of ["/", "/index.html", ...pagesHere, ...ANY_OTHER]) {
    assert.deepEqual(serve(APP, path).outcome, API, path);
  }
  assert.deepEqual(serve(APP, "/sign-in").outcome, RESUME);
  for (const path of STATIC_FILES) {
    assert.deepEqual(serve(APP, path).outcome, { file: path }, path);
  }
  for (const path of RESUME_PATHS) {
    // 307, not 308: a browser may keep a 308, and an app may want these paths one day.
    assert.deepEqual(serve(APP, path).outcome, { redirect: 307, location: `https://${SITE}${path}` }, path);
  }
  for (const path of [...SIGN_IN_API, "/api/auth/anything", ...PUBLIC_API]) {
    assert.deepEqual(serve(APP, path).outcome, API, path);
  }
  // No rewrite matches these, so Vercel answers them itself, as before.
  for (const path of ["/api/x", "/api/assets/x.js", "/api/auth"]) {
    assert.deepEqual(serve(APP, path).outcome, NOT_FOUND, path);
  }
  // A missing file under /assets/ is web's 404 now, no longer the gate's.
  for (const path of ["/assets/", "/assets/index-z9.js"]) {
    assert.deepEqual(serve(APP, path).outcome, NOT_FOUND, path);
  }
  for (const path of ["/sign-in", "/assets/index-a1.js", "/favicon.svg"]) {
    assert.ok(serve(APP, path).headers.includes("X-Robots-Tag"), path);
  }
  // The gate sets its own headers; vercel.json adds none to the api service's answers.
  for (const path of ["/", "/index.html", "/void", "/nope", "/api/me", "/api/health"]) {
    assert.deepEqual(serve(APP, path).headers, [], path);
  }
});

test("the public API reaches the api service on every host; the sign-in API only on the app host", () => {
  for (const host of [SITE, APP, PREVIEW]) {
    for (const path of PUBLIC_API) {
      assert.deepEqual(serve(host, path).outcome, API, `${host}${path}`);
      assert.deepEqual(serve(host, path).headers, [], `${host}${path}`);
    }
  }
  for (const path of SIGN_IN_API) {
    assert.deepEqual(serve(APP, path).outcome, API, path);
    assert.notDeepEqual(serve(SITE, path).outcome, API, path);
    assert.notDeepEqual(serve(PREVIEW, path).outcome, API, path);
  }
});

test("the OpenID Connect provider's paths reach the api service on the app host only, with no vercel.json headers", () => {
  for (const path of [...OIDC_API, "/api/oauth2/anything"]) {
    assert.deepEqual(serve(APP, path).outcome, API, path);
    assert.deepEqual(serve(APP, path).headers, [], path);
    // web's fallback skips /api, so the site and previews get its 404, as for the sign-in API.
    assert.deepEqual(serve(SITE, path).outcome, NOT_FOUND, path);
    assert.deepEqual(serve(PREVIEW, path).outcome, NOT_FOUND, path);
  }
  // Like /api/auth, the prefix alone matches no rewrite.
  assert.deepEqual(serve(APP, "/api/oauth2").outcome, NOT_FOUND);
});

test("the resume's paths on the app host are exactly the router's, plus the retired /home", () => {
  const routerPaths = Object.values(ROUTE_PATHS).filter((path) => path !== "/" && path !== ROUTE_PATHS.blackHole);
  assert.deepEqual([...RESUME_PATHS].sort(), [...routerPaths, "/home"].sort());
});

test("every host rule names src/hosts.ts's production pair, by exact match", () => {
  const conditions = [...vercel.redirects, ...vercel.rewrites, ...web.rewrites, ...web.headers].flatMap((rule) => [
    ...(rule.has ?? []),
    ...(rule.missing ?? []),
  ]);
  assert.ok(conditions.length > 0);
  for (const condition of conditions) {
    // A string value would be a regex (and adds ?host= to a rewrite); eq is an exact match.
    const { eq } = condition.value;
    assert.ok(eq === APP || eq === SITE, JSON.stringify(condition));
    assert.deepEqual(condition, { type: "host", value: { eq } });
  }
});

test("the api service is the container that backend/Dockerfile builds from the repository root", () => {
  assert.deepEqual(vercel.services.api, { root: "./", runtime: "container", entrypoint: "backend/Dockerfile" });
  assert.equal(web.root, "./");
});

test("the image holds the gate's one file from the same build directory, and its spa stage builds it", async () => {
  const dockerfile = await read("backend/Dockerfile");
  const { appDir } = app.buildDirs;
  assert.ok(dockerfile.includes(`COPY --from=spa /src/${appDir}/index.html /app/${appDir}/index.html`), "the landing");
  assert.deepEqual(dockerfile.match(/^COPY --from=spa \S+ \/app\/.*$/gm), [`COPY --from=spa /src/${appDir}/index.html /app/${appDir}/index.html`]);
  assert.match(dockerfile, /^RUN npx vite build$/m);
  assert.match(dockerfile, /^WORKDIR \/app$/m);
  const bases = dockerfile.match(/^FROM .*$/gm) ?? [];
  assert.ok(bases.length > 0);
  for (const from of bases) {
    assert.match(from, /^FROM \S+@sha256:[0-9a-f]{64}(?: AS \w+)?$/, from);
  }
});

/** backend/Dockerfile's stages: each one's name ("" for the last, unnamed one) and its instructions, in order. */
async function dockerStages() {
  const lines = (await read("backend/Dockerfile")).replace(/\\\n\s*/g, " ").split("\n");
  const stages: { name: string; lines: string[] }[] = [];
  for (const line of lines.filter((text) => text.trim() !== "" && !text.startsWith("#"))) {
    if (line.startsWith("FROM ")) {
      stages.push({ name: line.match(/ AS (\w+)$/)?.[1] ?? "", lines: [] });
    } else {
      stages.at(-1)?.lines.push(line.trim());
    }
  }
  return stages;
}

/** Whether a native-stage instruction is the RUN of Gradle's help on the build's own files, with no RUN flag (a mount would read the checkout). */
const isHelpStep = (line: string) =>
  /^RUN for attempt in 1 2 3; do\s+backend\/gradlew -p backend --no-daemon --console=plain --info help > help\.log 2>&1 && break;\s/.test(line);

test("on Vercel, where only PORT comes from the project, the image itself runs as nonroot on every interface", async () => {
  const final = (await dockerStages()).at(-1);
  assert.equal(final?.name, "");
  assert.deepEqual(
    final?.lines.filter((line) => /^(?:USER|ENV) /.test(line)),
    ["ENV HOST=0.0.0.0 PORT=8080 LANG=C.UTF-8", "USER nonroot"],
  );
});

test("native-image runs under a UTF-8 locale, which fixes how the executable decodes settings, and only after the spa stage", async () => {
  const native = (await dockerStages()).find((stage) => stage.name === "native");
  assert.ok(native);
  const build = native.lines.findIndex((line) => line.startsWith("RUN backend/gradlew -p backend --no-daemon --console=plain nativeCompile "));
  assert.ok(build > 0);
  const before = native.lines.slice(0, build);
  assert.ok(before.includes("ENV LANG=C.UTF-8 LC_ALL=C.UTF-8"), before.join("\n"));
  // Waiting for spa keeps the build's peak memory at native-image's own, the one measured on 2 CPUs and 8 GB.
  assert.ok(before.some((line) => line.startsWith("COPY --from=spa ")), before.join("\n"));
  assert.ok(native.lines[build].includes("! -name libawt_xawt.so"), "the X11 part of AWT, which distroless can't load, stays out");
});

test("the native stage runs Gradle on its own files before it copies the sources, so a source change keeps that layer", async () => {
  const native = (await dockerStages()).find((stage) => stage.name === "native");
  assert.ok(native);
  const help = native.lines.findIndex(isHelpStep);
  const sources = native.lines.indexOf("COPY backend ./backend");
  assert.ok(help > 0 && sources > help, native.lines.join("\n"));
  // Any step that reads the checkout (ADD, a bind mount) before help would tie that layer to the sources.
  const steps = native.lines.slice(0, help).filter((line) => /^(?:ADD|COPY|RUN) /.test(line));
  assert.deepEqual(steps, [
    "COPY --from=spa /spa-built /tmp/spa-built",
    "COPY backend/gradlew backend/build.gradle.kts backend/settings.gradle.kts backend/gradle.properties ./backend/",
    "COPY backend/gradle ./backend/gradle",
  ]);
});

test("nativeCompile starts with no project cache, so it hashes and verifies every cached artifact again, as on main", async () => {
  const native = (await dockerStages()).find((stage) => stage.name === "native");
  assert.ok(native);
  // help's backend/.gradle keeps the hashes it checked, reused for a file whose size and mtime stay; it goes in help's own step.
  const help = native.lines.filter(isHelpStep);
  assert.equal(help.length, 1, help.join("\n"));
  assert.ok(help[0].endsWith(" && rm -rf backend/.gradle backend/build help.log"), help[0]);
  // And COPY backend ./backend can't bring the checkout's in.
  const ignored = (await read(".dockerignore")).split("\n");
  assert.ok(ignored.includes("**/.gradle") && ignored.includes("backend/build"), ignored.join("\n"));
});

test("help, the build's first fetch from Maven Central, gets three tries, and its step fails if all three fail", async () => {
  const native = (await dockerStages()).find((stage) => stage.name === "native");
  const step = native?.lines.find(isHelpStep);
  assert.ok(step);
  const script = step.slice("RUN ".length);
  // --info lines: a 404, as each plugin marker's jar gives on every try; the causes a failed try has; and those a retried fetch leaves.
  const missing = "Resource missing. [HTTP GET: https://repo.maven.apache.org/maven2/marker.jar]\n";
  const causes = [
    "Failed to get resource: GET. [HTTP 503: https://repo.maven.apache.org/maven2/marker.pom)]",
    "I/O exception (java.net.SocketException) caught when processing request to {s}->https://repo.maven.apache.org:443: Connection reset",
    'Exception in thread "main" java.net.SocketTimeoutException: Read timed out',
    "",
  ].join("\n");
  const retried = [
    "I/O exception (java.net.SocketException) caught when processing request to {s}->https://repo.maven.apache.org:443: Connection reset",
    "Failed to get resource: GET. [HTTP 429: https://repo.maven.apache.org/maven2/marker.pom)]",
    "",
  ].join("\n");
  for (const [failures, rescued] of [[0, ""], [0, retried], [2, retried], [3, ""]] as const) {
    const dir = await mkdtemp(join(tmpdir(), "help-step-"));
    try {
      await mkdir(join(dir, "backend"));
      await mkdir(join(dir, "bin"));
      // A gradlew that fails its first runs and leaves a project cache each time, as Gradle does, with those lines among its other --info
      // lines; sleep notes its wait and returns.
      const gradlew = [
        "#!/bin/sh",
        "mkdir -p backend/.gradle",
        'echo "$*" >> runs',
        "echo 'Caching disabled for task'",
        "cat missing",
        "left=$(cat left)",
        '[ "$left" -eq 0 ] && cat rescued && echo "BUILD SUCCESSFUL" && exit 0',
        "echo $((left - 1)) > left",
        "cat causes",
        "printf '* What went wrong:\\nPlugin was not found\\n\\n* Try:\\n> Run with --stacktrace\\n\\nBUILD FAILED\\n'",
        "exit 1",
        "",
      ].join("\n");
      await writeFile(join(dir, "backend/gradlew"), gradlew, { mode: 0o755 });
      await writeFile(join(dir, "bin/sleep"), '#!/bin/sh\necho "$1" >> sleeps\n', { mode: 0o755 });
      await writeFile(join(dir, "left"), `${failures}\n`);
      await writeFile(join(dir, "missing"), missing);
      await writeFile(join(dir, "causes"), causes);
      await writeFile(join(dir, "rescued"), rescued);
      const { status, stdout } = spawnSync("sh", ["-c", script], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}` },
      });
      const runs = (await readFile(join(dir, "runs"), "utf8")).split("\n").filter(Boolean);
      assert.ok(runs.every((args) => args.split(" ").includes("--info")), runs.join("\n"));
      const sleeps = existsSync(join(dir, "sleeps")) ? (await readFile(join(dir, "sleeps"), "utf8")).split("\n").filter(Boolean) : [];
      const cacheLeft = existsSync(join(dir, "backend/.gradle"));
      const logLeft = existsSync(join(dir, "help.log"));
      // Each failed try prints its 404s, its causes and Gradle's error, and no other line of its log; the passing try prints only what
      // Gradle's retries rescued.
      const failed = `${missing}${causes}* What went wrong:\nPlugin was not found\n\n* Try:\n`;
      const retry = (attempt: number) => `help failed (try ${attempt} of 3); trying again in 20 s\n`;
      const expected =
        failures < 3
          ? {
              status: 0,
              runs: failures + 1,
              sleeps: Array(failures).fill("20"),
              cacheLeft: false,
              logLeft: false,
              stdout: [1, 2].slice(0, failures).map((attempt) => failed + retry(attempt)).join("") + rescued,
            }
          : { status: 1, runs: 3, sleeps: ["20", "20"], cacheLeft: true, logLeft: true, stdout: failed + retry(1) + failed + retry(2) + failed };
      assert.deepEqual({ status, runs: runs.length, sleeps, cacheLeft, logLeft, stdout }, expected, `${failures} failures, ${rescued ? "a" : "no"} rescued fetch`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("every backend build, the image's help included, retries a fetch's connection failure for about a minute, not Gradle's 3 s", async () => {
  // Internal names Gradle 9.9.4 reads; no test runs Gradle, so a Gradle update needs them checked by hand.
  const properties = (await read("backend/gradle.properties")).split("\n");
  for (const setting of ["systemProp.org.gradle.internal.repository.max.tentatives=6", "systemProp.org.gradle.internal.repository.initial.backoff=2000"]) {
    assert.ok(properties.includes(setting), setting);
  }
});

test("web's build command writes the files the build directory names", async () => {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const { scripts } = JSON.parse(await read("package.json"));
  assert.equal(web.buildCommand, "npm run build");
  assert.equal(web.installCommand, "npm ci --include=dev");
  assert.equal(web.framework, "vite");
  assert.deepEqual(scripts.build.split(" && "), ["npm run typecheck", "vite build"]);
  const outDir = (await resolveConfig({ root, logLevel: "silent" }, "build")).build.outDir;
  assert.equal(resolve(root, outDir), resolve(root, app.buildDirs.appDir));
  assert.equal(web.outputDirectory, app.buildDirs.appDir);
});

test("hashed files under /assets/ are kept a year on every host; every other path, and the api service's, keeps revalidating", () => {
  const cacheControl = (host: string, path: string) => serve(host, path).values["Cache-Control"];
  for (const host of [SITE, APP, PREVIEW]) {
    for (const path of BUILT_FILES) {
      assert.deepEqual(serve(host, path).outcome, { file: path }, `${host}${path}`);
      assert.equal(cacheControl(host, path), "public, max-age=31536000, immutable", `${host}${path}`);
    }
    // Vercel's own default for these, public, max-age=0, must-revalidate, stays.
    for (const path of ["/", "/index.html", "/sign-in", "/system", "/experience", "/favicon.svg", "/robots.txt", "/nope", "/assets", "/assets/", ...PUBLIC_API]) {
      assert.equal(cacheControl(host, path), undefined, `${host}${path}`);
    }
  }
  for (const path of ["/", "/index.html", "/nope", "/other-assets/index-a1.js", "/api/me", "/api/auth/get-session"]) {
    assert.equal(cacheControl(APP, path), undefined, path);
  }
});

test("a missing /assets/ file gets the year-long Cache-Control from web on every host: index.html on www and previews, a 404 on app", () => {
  // As for a page load that straddles a deploy.
  const missing = "/assets/index-z9.js";
  assert.deepEqual(serve(SITE, missing).outcome, RESUME);
  assert.deepEqual(serve(PREVIEW, missing).outcome, RESUME);
  assert.deepEqual(serve(APP, missing).outcome, NOT_FOUND);
  for (const host of [SITE, APP, PREVIEW]) {
    assert.equal(serve(host, missing).values["Cache-Control"], "public, max-age=31536000, immutable", host);
  }
});

test("every page gets one CSP that keeps code same-origin; only www and app may also fetch from the other of the two", () => {
  // The other host's page and files, asked for early when moving between the hosts. app's names all of www, as a
  // source for www's "/" would match every path anyway.
  const connect: Record<string, string> = {
    [SITE]: `'self' https://${APP}${ROUTE_PATHS.blackHole} https://${APP}/assets/`,
    [APP]: `'self' https://${SITE}`,
    [PREVIEW]: "'self'",
  };
  const policies = new Set<string>();
  for (const host of [SITE, APP, PREVIEW]) {
    for (const path of ["/", "/system", "/sign-in", "/nope", "/contact/", "/assets/index-a1.js", "/favicon.svg"]) {
      const { outcome, headers, values } = serve(host, path);
      if (!("file" in outcome)) {
        continue;
      }
      // A second CSP would be enforced too, so each host's rule is the only one there.
      assert.equal(headers.filter((key) => key.toLowerCase() === "content-security-policy").length, 1, `${host}${path}`);
      const directives = cspDirectives(values["Content-Security-Policy"]);
      assert.deepEqual(
        Object.fromEntries(["script-src", "style-src", "connect-src", "object-src"].map((name) => [name, directives.get(name)])),
        { "script-src": "'self'", "style-src": "'self'", "connect-src": connect[host], "object-src": "'none'" },
        `${host}${path}`,
      );
      directives.delete("connect-src");
      policies.add(JSON.stringify([...directives]));
    }
  }
  assert.equal(policies.size, 1, "the hosts' policies differ only in connect-src");

  // The gate sends the app host's CSP with the landing, which vercel.json's headers don't reach.
  assert.equal(app.siteCsp, serve(APP, "/sign-in").values["Content-Security-Policy"]);
});

test("a Vercel build refuses each VITE_ variable the pages read, since the api image builds the landing without them, and takes Vercel's own", async () => {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const read = new Set<string>();
  for (const entry of await readdir(new URL("../../src/", import.meta.url), { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      for (const [name] of (await readFile(resolve(entry.parentPath, entry.name), "utf8")).matchAll(/\bVITE_[A-Z0-9_]+/g)) {
        read.add(name);
      }
    }
  }
  assert.ok(read.has("VITE_API_BASE_URL") && read.has("VITE_PUBLIC_CONTACT_EMAIL"), [...read].join(", "));
  // Vercel adds these to every Vite build (its framework environment variables).
  const vercelOwn = { VITE_VERCEL_ENV: "production", VITE_VERCEL_URL: "theweb-abc.vercel.app", VITE_VERCEL_GIT_COMMIT_SHA: "0123abcd" };
  const names = ["VERCEL", ...read, ...Object.keys(vercelOwn)];
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  const build = () => resolveConfig({ root, logLevel: "silent" }, "build");
  try {
    process.env.VERCEL = "1";
    Object.assign(process.env, vercelOwn);
    await build();
    for (const name of read) {
      // Set at all, even empty.
      process.env[name] = "";
      await assert.rejects(build(), new RegExp(`Unset ${name} in the Vercel project`), name);
      delete process.env[name];
    }
    delete process.env.VERCEL;
    process.env.VITE_API_BASE_URL = "https://www.gahyki.com";
    await build();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
});
