import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { resolveConfig } from "vite";
import { APP_PAGES } from "../../server/appPages.js";
import { BUILD_DIRS, SITE_CSP } from "../../server/appGate.js";
import { HOST_PAIRS, vercelDestination, vercelSource } from "../../src/hosts.js";
import { ROUTE_PATHS } from "../../src/router.js";
import { cspDirectives } from "../helpers/csp.js";

type Condition = { type: string; value: { eq: string } };
type Conditional = { has?: Condition[]; missing?: Condition[] };
type VercelConfig = {
  buildCommand: string;
  outputDirectory: string;
  functions: Record<string, { includeFiles?: string }>;
  routes: (Conditional & { src: string; dest: string })[];
  redirects: (Conditional & { source: string; destination: string; permanent: boolean })[];
  rewrites: (Conditional & { source: string; destination: string })[];
  headers: (Conditional & { source: string; headers: { key: string; value: string }[] })[];
};

const vercel: VercelConfig = JSON.parse(await readFile(new URL("../../vercel.json", import.meta.url), "utf8"));
const { site: SITE, app: APP } = HOST_PAIRS[0];
const PREVIEW = "theweb-git-main-gahyki.vercel.app";

/** What dist/ holds after a build: index.html, public/'s files, and hashed files under assets/. */
const PUBLIC_FILES = (await readdir(new URL("../../public/", import.meta.url))).map((name) => `/${name}`);
const isStatic = (path: string) => path === "/index.html" || PUBLIC_FILES.includes(path) || /^\/assets\/[^/]+$/.test(path);
/** One function per api/*.ts file, answering on every host. */
const FUNCTIONS = (await readdir(new URL("../../api/", import.meta.url))).map((name) =>
  name === "index.ts" ? "/api" : `/api/${name.replace(/\.ts$/, "")}`,
);

const hostIs = (condition: Condition, host: string) => {
  assert.equal(condition.type, "host", "the model reads only host conditions");
  return condition.value.eq === host;
};
const appliesTo = (rule: Conditional, host: string) =>
  (rule.has ?? []).every((condition) => hostIs(condition, host)) &&
  (rule.missing ?? []).every((condition) => !hostIs(condition, host));

type Outcome = { file: string } | { fn: string } | { redirect: number; location: string } | { status: 404 };
const fileOrFunction = (path: string): Outcome | undefined =>
  FUNCTIONS.includes(path) ? { fn: path } : isStatic(path) ? { file: path } : undefined;

/**
 * vercel.json in Vercel's order (@vercel/routing-utils' getTransformedRoutes): routes, redirects,
 * headers, then the filesystem (dist/ and api/*.ts, with index.html for "/"), then the first
 * matching rewrite. A function sees the request's own path. `headers` are vercel.json's keys only.
 */
function serve(host: string, path: string): { outcome: Outcome; headers: string[] } {
  for (const route of vercel.routes) {
    if (new RegExp(route.src).test(path) && appliesTo(route, host)) {
      return { outcome: fileOrFunction(route.dest) ?? { status: 404 }, headers: [] };
    }
  }
  for (const redirect of vercel.redirects) {
    const location = vercelDestination(redirect, path);
    if (location !== null && appliesTo(redirect, host)) {
      return { outcome: { redirect: redirect.permanent ? 308 : 307, location }, headers: [] };
    }
  }
  const headers = vercel.headers
    .filter((rule) => vercelSource(rule.source).test(path) && appliesTo(rule, host))
    .flatMap((rule) => rule.headers.map((header) => header.key));
  const found = fileOrFunction(path === "/" ? "/index.html" : path);
  if (found) {
    return { outcome: found, headers };
  }
  const rewrite = vercel.rewrites.find((candidate) => vercelSource(candidate.source).test(path) && appliesTo(candidate, host));
  return { outcome: (rewrite && fileOrFunction(rewrite.destination)) ?? { status: 404 }, headers };
}

const RESUME = { file: "/index.html" };
const GATE = { fn: "/api" };
const NOT_FOUND = { status: 404 };
const RESUME_PATHS = ["/system", "/experience", "/thinking", "/github", "/contact", "/home"];
const ANY_OTHER = ["/nope", "/contact/", "/void/", "/VOID", "/apiary", "/sandbox-assets/index-a1.js", "/assets/", "/index"];
const API_FUNCTIONS = ["/api", "/api/contact", "/api/github", "/api/age", "/api/health"];
const SIGN_IN_API = ["/api/auth/sign-in/email", "/api/auth/get-session", "/api/auth/register/check", "/api/me"];
const STATIC_FILES = ["/assets/index-a1.js", "/favicon.svg", "/robots.txt"];

/** The keys serve() reads. Vercel acts on others it would skip (trailingSlash, statusCode, methods), so those fail here. */
const MODELED: Record<"routes" | "redirects" | "rewrites" | "headers", string[]> = {
  routes: ["src", "has", "missing", "dest"],
  redirects: ["source", "has", "missing", "destination", "permanent"],
  rewrites: ["source", "has", "missing", "destination"],
  headers: ["source", "has", "missing", "headers"],
};
const BUILD_KEYS = ["installCommand", "buildCommand", "outputDirectory", "framework", "functions"];

test("vercel.json has only the fields the model reads", () => {
  const keysOutside = (value: object, known: string[]) => Object.keys(value).filter((key) => !known.includes(key));
  assert.deepEqual(keysOutside(vercel, [...BUILD_KEYS, ...Object.keys(MODELED)]), []);
  for (const [list, known] of Object.entries(MODELED)) {
    for (const rule of vercel[list as keyof typeof MODELED]) {
      assert.deepEqual(keysOutside(rule, known), [], `${list} ${JSON.stringify(rule)}`);
    }
  }
});

test("the model's filesystem is the build's: public/ holds only what /void needs, and api/me.ts is gone", () => {
  assert.deepEqual([...PUBLIC_FILES].sort(), ["/favicon.svg", "/robots.txt"]);
  assert.deepEqual([...FUNCTIONS].sort(), [...API_FUNCTIONS].sort());
});

for (const host of [SITE, PREVIEW]) {
  test(`${host} serves the resume, and has no sign-in API`, () => {
    for (const path of ["/", "/index.html", ...STATIC_FILES]) {
      assert.deepEqual(serve(host, path).outcome, { file: path === "/" ? "/index.html" : path }, path);
    }
    for (const path of [...RESUME_PATHS, ...ANY_OTHER]) {
      assert.deepEqual(serve(host, path).outcome, RESUME, path);
    }
    for (const path of API_FUNCTIONS) {
      assert.deepEqual(serve(host, path).outcome, { fn: path }, path);
    }
    for (const path of [...SIGN_IN_API, "/api/x", "/api/sandbox-assets/x.js"]) {
      assert.deepEqual(serve(host, path).outcome, NOT_FOUND, path);
    }
    for (const path of ["/", "/void", "/system", "/assets/index-a1.js", "/nope"]) {
      assert.ok(!serve(host, path).headers.includes("X-Robots-Tag"), path);
    }
  });
}

test(`${SITE} sends /void to the app host; a preview keeps it, as the page does`, () => {
  assert.deepEqual(serve(SITE, "/void").outcome, { redirect: 307, location: `https://${APP}/void` });
  assert.deepEqual(serve(PREVIEW, "/void").outcome, RESUME);
});

test(`${APP} sends every path but /void, the files /void needs and the API to the app host's gate`, () => {
  for (const path of ["/", "/index.html", ...APP_PAGES.map((page) => page.path), ...ANY_OTHER]) {
    assert.deepEqual(serve(APP, path).outcome, GATE, path);
  }
  assert.deepEqual(serve(APP, "/void").outcome, RESUME);
  for (const path of STATIC_FILES) {
    assert.deepEqual(serve(APP, path).outcome, { file: path }, path);
  }
  for (const path of RESUME_PATHS) {
    // 307, not 308: a browser may keep a 308, and the sandbox may want these paths one day.
    assert.deepEqual(serve(APP, path).outcome, { redirect: 307, location: `https://${SITE}${path}` }, path);
  }
  for (const path of [...SIGN_IN_API, "/api/auth/anything"]) {
    assert.deepEqual(serve(APP, path).outcome, GATE, path);
  }
  for (const path of API_FUNCTIONS) {
    assert.deepEqual(serve(APP, path).outcome, { fn: path }, path);
  }
  for (const path of ["/api/x", "/api/sandbox-assets/x.js"]) {
    assert.deepEqual(serve(APP, path).outcome, NOT_FOUND, path);
  }
  for (const path of ["/void", "/assets/index-a1.js", "/nope", "/sandbox-assets/index-a1.js"]) {
    assert.ok(serve(APP, path).headers.includes("X-Robots-Tag"), path);
  }
  // Answered before vercel.json's headers, so the gate sets its own.
  assert.deepEqual(serve(APP, "/").headers, []);
});

test("the resume's paths on the app host are exactly the router's, plus the retired /home", () => {
  const routerPaths = Object.values(ROUTE_PATHS).filter((path) => path !== "/" && path !== ROUTE_PATHS.blackHole);
  assert.deepEqual([...RESUME_PATHS].sort(), [...routerPaths, "/home"].sort());
});

test("every host rule names src/hosts.ts's production pair, by exact match", () => {
  const conditions = [...vercel.routes, ...vercel.redirects, ...vercel.rewrites, ...vercel.headers].flatMap((rule) => [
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

test("the sandbox build and the site's page, the landing, ship inside the function that answers the gate", () => {
  assert.deepEqual(vercel.functions, {
    "api/index.ts": { includeFiles: `{${BUILD_DIRS.sandboxDir}/**,${BUILD_DIRS.appDir}/index.html}` },
  });
});

test("vercel.json's build command writes the files the function bundles", async () => {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const { scripts } = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
  assert.equal(vercel.buildCommand, "npm run build");
  const steps: string[] = scripts.build.split(" && ");
  assert.ok(steps.includes("npm run build:sandbox"), scripts.build);
  assert.equal(scripts["build:sandbox"], "vite build --config vite.sandbox.config.ts");
  assert.equal(steps.at(-1), "vite build");
  const outDir = async (configFile?: string) =>
    resolve(root, (await resolveConfig({ root, configFile, logLevel: "silent" }, "build")).build.outDir);
  assert.equal(await outDir("vite.sandbox.config.ts"), resolve(root, BUILD_DIRS.sandboxDir));
  assert.equal(await outDir(), resolve(root, BUILD_DIRS.appDir));
  assert.equal(vercel.outputDirectory, BUILD_DIRS.appDir);
});

test("every app path gets a CSP that keeps code same-origin and pins fetch origins", () => {
  const isCsp = (header: { key: string }) => header.key.toLowerCase() === "content-security-policy";
  const cspHeaders = vercel.headers.flatMap((candidate) => candidate.headers).filter(isCsp);
  // The checks below read one CSP, so no rule may add another.
  assert.equal(cspHeaders.length, 1, "want exactly one CSP header");
  for (const host of [SITE, APP, PREVIEW]) {
    for (const path of ["/system", "/void", "/nope", "/contact/", "/assets/index-a1.js"]) {
      const { outcome, headers } = serve(host, path);
      if ("file" in outcome) {
        assert.ok(headers.includes("Content-Security-Policy"), `${host}${path}`);
      }
    }
  }

  // The gate sends the same CSP with the landing, which vercel.json's headers don't reach.
  assert.equal(SITE_CSP, cspHeaders[0].value);

  const directives = cspDirectives(cspHeaders[0].value);
  assert.deepEqual(
    Object.fromEntries(
      ["script-src", "style-src", "connect-src", "object-src"].map((name) => [
        name,
        directives.get(name),
      ]),
    ),
    {
      "script-src": "'self'",
      "style-src": "'self'",
      "connect-src": "'self'",
      "object-src": "'none'",
    },
  );
});
