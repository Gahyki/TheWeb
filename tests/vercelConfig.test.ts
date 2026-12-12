import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { ROUTE_PATHS } from "../src/router.js";

type VercelConfig = {
  rewrites: { source: string; destination: string }[];
  headers: { source: string; headers: { key: string; value: string }[] }[];
};

const vercel: VercelConfig = JSON.parse(
  await readFile(new URL("../vercel.json", import.meta.url), "utf8"),
);

/** These sources have no named params, so each reads as a whole-path regex. */
const matcher = (source: string) => new RegExp(`^${source}$`);

const APP_PATHS = [...Object.values(ROUTE_PATHS), "/contact/", "/nope", "/apiary"];

test("the SPA rewrite serves index.html for app paths and never for /api", () => {
  // Vercel applies the first matching rewrite.
  const rewriteOf = (path: string) =>
    vercel.rewrites.find((rewrite) => matcher(rewrite.source).test(path))?.destination;

  for (const path of APP_PATHS) {
    assert.equal(rewriteOf(path), "/index.html", path);
  }
  for (const path of ["/api", "/api/", "/api/health", "/api/contact", "/api/me", "/api/authority"]) {
    assert.equal(rewriteOf(path), undefined, path);
  }
  // Vercel maps one file per path, so nested Better Auth routes share api/index.ts.
  for (const path of ["/api/auth/sign-in/email", "/api/auth/two-factor/verify-totp"]) {
    assert.equal(rewriteOf(path), "/api", path);
  }
});

test("every app path gets a CSP that keeps code same-origin and pins fetch origins", () => {
  const isCsp = (header: { key: string }) => header.key.toLowerCase() === "content-security-policy";
  const cspHeaders = vercel.headers.flatMap((candidate) => candidate.headers).filter(isCsp);
  // The checks below read one CSP, so no rule may add another.
  assert.equal(cspHeaders.length, 1, "want exactly one CSP header");
  const rule = vercel.headers.find((candidate) => candidate.headers.some(isCsp));
  assert.ok(rule);
  for (const path of APP_PATHS) {
    assert.match(path, matcher(rule.source));
  }

  const csp = cspHeaders[0].value;
  const entries = csp.split(";").map((directive): [string, string] => {
    const [name, ...sources] = directive.trim().split(/\s+/);
    return [name.toLowerCase(), sources.join(" ")];
  });
  const directives = new Map(entries);
  // Browsers use a repeated directive's first copy; the Map keeps the last.
  assert.equal(directives.size, entries.length, "repeated CSP directive");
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
