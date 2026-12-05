import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { resolveConfig } from "vite";
import { parseSupabaseUrl } from "../server/auth.js";
import { checkClientEnv } from "../vite.config.js";
import vercel from "../vercel.json" with { type: "json" };

const SECRET = "sb_secret_abc123";

test("publishable settings, empty ones, or none pass", () => {
  checkClientEnv({});
  checkClientEnv({ VITE_SUPABASE_PUBLISHABLE_KEY: "", VITE_SUPABASE_URL: "" });
  checkClientEnv({
    VITE_SUPABASE_URL: "https://test-project.supabase.co",
    VITE_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test",
    VITE_API_BASE_URL: "https://api.example.com",
  });
});

test("the publishable key slot takes only a publishable key", () => {
  for (const value of ["eyJhbGciOiJIUzI1NiJ9.e30.x", "publishable", " sb_publishable_test"]) {
    assert.throws(
      () => checkClientEnv({ VITE_SUPABASE_PUBLISHABLE_KEY: value }),
      /VITE_SUPABASE_PUBLISHABLE_KEY must be a publishable key/,
      value,
    );
  }
});

test("a secret key in any VITE_* value fails, named but never printed", () => {
  for (const name of ["VITE_SUPABASE_PUBLISHABLE_KEY", "VITE_API_BASE_URL"]) {
    assert.throws(
      () => checkClientEnv({ VITE_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test", [name]: SECRET }),
      (error: Error) => error.message.includes(`${name} holds a Supabase secret key`) && !error.message.includes(SECRET),
    );
  }
});

const SUPABASE_URLS = [
  "",
  "https://test-project.supabase.co",
  "https://test-project.supabase.co/",
  "https://test-project.supabase.co:443",
  "https://test-project.supabase.co:8443",
  "https://test-project.supabase.co/rest/v1",
  "https://test-project.supabase.co//",
  "https://test-project.supabase.co/?a=1",
  "https://test-project.supabase.co/#a",
  "https://user:pass@test-project.supabase.co",
  " https://test-project.supabase.co ",
  "http://localhost:54321",
  "http://localhost:54321/auth/v1",
  "http://LOCALHOST:54321",
  "http://127.0.0.1:54321",
  "http://[::1]:54321",
  "https://localhost:54321",
  "https://127.0.0.1:54321",
  "https://[::1]:54321",
  "https://auth.example.com",
  "https://supabase.co",
  "https://evilsupabase.co",
  "https://test-project.supabase.co.evil.com",
  "test-project.supabase.co",
  "test-project.supabase.co:443",
  "//test-project.supabase.co",
  "https://",
  "http://test-project.supabase.co",
  "http://localhost.example.com",
  "http://127.0.0.2:54321",
  "ftp://test-project.supabase.co",
  "wss://test-project.supabase.co",
  "javascript:alert(1)",
];

const accepts = (check: () => unknown) => {
  try {
    check();
    return true;
  } catch {
    return false;
  }
};

test("the Supabase URL slot takes https, or http only on a loopback host", () => {
  for (const url of [
    "https://test-project.supabase.co",
    "http://localhost:54321",
    "http://127.0.0.1:54321",
    "http://[::1]:54321",
  ]) {
    checkClientEnv({ VITE_SUPABASE_URL: url });
  }
  for (const url of ["test-project.supabase.co", "http://test-project.supabase.co", "https://"]) {
    assert.throws(
      () => checkClientEnv({ VITE_SUPABASE_URL: url }),
      /VITE_SUPABASE_URL must be an https URL \(http is allowed only for loopback hosts\)\./,
      url,
    );
  }
});

test("the Supabase URL slot takes only the project origin", () => {
  for (const url of [
    "https://test-project.supabase.co/",
    "https://test-project.supabase.co:443",
    " https://test-project.supabase.co ",
  ]) {
    checkClientEnv({ VITE_SUPABASE_URL: url });
  }
  for (const url of [
    "https://test-project.supabase.co/rest/v1",
    "https://test-project.supabase.co//",
    "https://test-project.supabase.co/?a=1",
    "https://test-project.supabase.co/#a",
    "https://user:pass@test-project.supabase.co",
  ]) {
    assert.throws(
      () => checkClientEnv({ VITE_SUPABASE_URL: url }),
      /VITE_SUPABASE_URL must be only the project origin, like https:\/\/<ref>\.supabase\.co, with no path\./,
      url,
    );
  }
});

test("the Supabase URL slot takes only hosts and ports the deployed CSP lets the browser reach, or a loopback host", () => {
  for (const url of [
    "https://test-project.supabase.co",
    "https://TEST-PROJECT.SUPABASE.CO",
    "https://eu.test-project.supabase.co",
    "https://localhost:54321",
    "https://127.0.0.1:54321",
    "https://[::1]:54321",
  ]) {
    checkClientEnv({ VITE_SUPABASE_URL: url });
  }
  for (const url of [
    "https://auth.example.com",
    "https://supabase.co",
    "https://evilsupabase.co",
    "https://x.supabase.co.evil.com",
    "https://test-project.supabase.co:8443",
  ]) {
    assert.throws(
      () => checkClientEnv({ VITE_SUPABASE_URL: url }),
      /VITE_SUPABASE_URL must be an https:\/\/<ref>\.supabase\.co origin on the default port: the CSP's connect-src \(vercel\.json\) blocks other hosts and ports/,
      url,
    );
  }
});

const connectSrc =
  vercel.headers
    .flatMap((rule) => rule.headers)
    .find((header) => header.key === "Content-Security-Policy")
    ?.value.split(";")
    .map((directive) => directive.trim().split(/\s+/))
    .find(([name]) => name === "connect-src")
    ?.slice(1) ?? [];

const cspBlocks = (url: string) => {
  const parsed = URL.parse(url);
  if (!parsed) {
    return false;
  }
  return !connectSrc.some((source) => {
    const allowed = URL.parse(source.replace("*.", "wildcard."));
    if (parsed.protocol !== "https:" || allowed?.protocol !== "https:" || parsed.port !== allowed.port) {
      return false;
    }
    return source.includes("*.")
      ? parsed.hostname.endsWith(allowed.hostname.slice("wildcard".length))
      : parsed.hostname === allowed.hostname;
  });
};

const loopback = (url: string) => ["localhost", "127.0.0.1", "[::1]"].includes(URL.parse(url)?.hostname ?? "");

test("the build takes every Supabase host the deployed CSP's connect-src allows", () => {
  const samples = connectSrc
    .filter((source) => source.startsWith("https://"))
    .map((source) => source.replace("*", "test-project"));
  assert.ok(samples.length > 0);
  for (const url of samples) {
    assert.ok(!cspBlocks(url), url);
    checkClientEnv({ VITE_SUPABASE_URL: url });
  }
});

const apiTakesUnchanged = (url: string) => {
  const parsed = parseSupabaseUrl(url);
  if (parsed && parsed.href !== new URL(url).href) {
    throw new Error(`the API trims ${url} to ${parsed.href}`);
  }
};

test("the build accepts exactly the Supabase URLs the API takes unchanged, minus non-loopback ones the deployed CSP blocks", () => {
  const verdicts = (check: (url: string) => unknown) =>
    Object.fromEntries(SUPABASE_URLS.map((url) => [url, accepts(() => check(url))]));
  const api = verdicts(apiTakesUnchanged);
  assert.ok(Object.values(api).includes(true) && Object.values(api).includes(false));
  for (const url of ["https://auth.example.com", "https://test-project.supabase.co:8443", "https://localhost:54321"]) {
    assert.ok(api[url] && cspBlocks(url), url);
  }
  assert.deepEqual(
    verdicts((url) => checkClientEnv({ VITE_SUPABASE_URL: url })),
    Object.fromEntries(SUPABASE_URLS.map((url) => [url, api[url] && (loopback(url) || !cspBlocks(url))])),
  );
});

test("the dev server and the build both refuse a Supabase URL without https", async () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const before = process.env.VITE_SUPABASE_URL;
  process.env.VITE_SUPABASE_URL = "test-project.supabase.co";
  try {
    for (const command of ["serve", "build"] as const) {
      await assert.rejects(
        resolveConfig({ root, logLevel: "silent" }, command),
        /VITE_SUPABASE_URL must be an https URL/,
        command,
      );
    }
  } finally {
    if (before === undefined) {
      delete process.env.VITE_SUPABASE_URL;
    } else {
      process.env.VITE_SUPABASE_URL = before;
    }
  }
});
