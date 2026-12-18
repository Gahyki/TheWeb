import assert from "node:assert/strict";
import { test } from "node:test";
import { forLocalPair, HOST_PAIRS, holdsOn, hostRole, productionHost, vercelSource } from "../../src/hosts.js";

const roleAt = (href: string) => hostRole(new URL(href));

test("production's site and app hosts point at each other over https", () => {
  assert.deepEqual(roleAt("https://www.gahyki.com/system"), { role: "site", app: "https://app.gahyki.com" });
  assert.deepEqual(roleAt("https://app.gahyki.com/sign-in#invite=x"), { role: "app", site: "https://www.gahyki.com" });
});

test("the local pair keeps the page's scheme and port", () => {
  assert.deepEqual(roleAt("http://site.localhost:4176/sign-in"), { role: "site", app: "http://app.localhost:4176" });
  assert.deepEqual(roleAt("http://app.localhost:4176/sign-in"), { role: "app", site: "http://site.localhost:4176" });
  assert.deepEqual(roleAt("http://app.localhost/"), { role: "app", site: "http://site.localhost" });
});

test("every other host is one host for both, as before", () => {
  for (const href of [
    "http://127.0.0.1:4174/sign-in",
    "http://localhost:5173/sign-in",
    "https://gahyki.com/sign-in",
    "https://theweb-git-main-gahyki.vercel.app/sign-in",
    "https://theweb.vercel.app/",
    "https://app.gahyki.com.example.com/sign-in",
    "https://www.gahyki.com.evil.example/sign-in",
    "http://other.localhost:4176/sign-in",
  ]) {
    assert.deepEqual(roleAt(href), { role: "single" }, href);
  }
});

test("forLocalPair names the local pair's origins, with the page's port, in place of production's", () => {
  const policy = "default-src 'self'; connect-src 'self' https://www.gahyki.com https://app.gahyki.com";
  const local = "default-src 'self'; connect-src 'self' http://site.localhost:4176 http://app.localhost:4176";
  assert.equal(forLocalPair(policy, new URL("http://site.localhost:4176/system")), local);
  assert.equal(forLocalPair(policy, new URL("http://app.localhost:4176/sign-in")), local);
  for (const href of ["https://www.gahyki.com/", "https://app.gahyki.com/sign-in", "http://127.0.0.1:4175/", "https://theweb.vercel.app/"]) {
    assert.equal(forLocalPair(policy, new URL(href)), policy, href);
  }
});

test("productionHost: a local pair's host gets the rules of production's host of the same role, any other host its own", () => {
  assert.equal(productionHost("site.localhost"), "www.gahyki.com");
  assert.equal(productionHost("app.localhost"), "app.gahyki.com");
  for (const host of ["www.gahyki.com", "app.gahyki.com", "127.0.0.1", "localhost", "theweb.vercel.app"]) {
    assert.equal(productionHost(host), host);
  }
});

test("holdsOn reads a rule's host conditions as Vercel does, on production's host for a local pair's", () => {
  const host = (eq: string) => ({ type: "host", value: { eq } });
  const www = { has: [host("www.gahyki.com")] };
  const neither = { missing: [host("www.gahyki.com"), host("app.gahyki.com")] };
  const every = {};
  const holds = (hostname: string) => [www, neither, every].map((rule) => holdsOn(rule, hostname));
  assert.deepEqual(holds("www.gahyki.com"), [true, false, true]);
  assert.deepEqual(holds("site.localhost"), [true, false, true]);
  assert.deepEqual(holds("app.gahyki.com"), [false, false, true]);
  assert.deepEqual(holds("app.localhost"), [false, false, true]);
  assert.deepEqual(holds("127.0.0.1"), [false, true, true]);
});

test("production's pair is the first, which vercel.json's host rules name", () => {
  assert.deepEqual(HOST_PAIRS[0], { site: "www.gahyki.com", app: "app.gahyki.com" });
});

test("vercelSource throws on source forms it doesn't read as Vercel does", () => {
  // Vercel's: "." is itself, "?", "*" or "+" after a group take the "/" before it too, "{...}" groups, ":name" is a segment.
  for (const source of ["/robots.txt", "/sign-in/:rest(.*)?", "/a/(b)*", "/a/(b)+", "/a{b}", "/:name", "/a(b", "/a)b"]) {
    assert.throws(() => vercelSource(source), /^Error: Unsupported vercel\.json source: /, source);
  }
  assert.ok(vercelSource("/a-b_1/((?!x(?:/|$)).*)").test("/a-b_1/xy"));
});
