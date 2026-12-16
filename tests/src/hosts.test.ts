import assert from "node:assert/strict";
import { test } from "node:test";
import { HOST_PAIRS, hostRole, vercelSource } from "../../src/hosts.js";

const roleAt = (href: string) => hostRole(new URL(href));

test("production's site and app hosts point at each other over https", () => {
  assert.deepEqual(roleAt("https://www.gahyki.com/system"), { role: "site", app: "https://app.gahyki.com" });
  assert.deepEqual(roleAt("https://app.gahyki.com/void#invite=x"), { role: "app", site: "https://www.gahyki.com" });
});

test("the local pair keeps the page's scheme and port", () => {
  assert.deepEqual(roleAt("http://site.localhost:4176/void"), { role: "site", app: "http://app.localhost:4176" });
  assert.deepEqual(roleAt("http://app.localhost:4176/void"), { role: "app", site: "http://site.localhost:4176" });
  assert.deepEqual(roleAt("http://app.localhost/"), { role: "app", site: "http://site.localhost" });
});

test("every other host is one host for both, as before", () => {
  for (const href of [
    "http://127.0.0.1:4174/void",
    "http://localhost:5173/void",
    "https://gahyki.com/void",
    "https://theweb-git-main-gahyki.vercel.app/void",
    "https://theweb.vercel.app/",
    "https://app.gahyki.com.example.com/void",
    "https://www.gahyki.com.evil.example/void",
    "http://other.localhost:4176/void",
  ]) {
    assert.deepEqual(roleAt(href), { role: "single" }, href);
  }
});

test("production's pair is the first, which vercel.json's host rules name", () => {
  assert.deepEqual(HOST_PAIRS[0], { site: "www.gahyki.com", app: "app.gahyki.com" });
});

test("vercelSource throws on source forms it doesn't read as Vercel does", () => {
  // Vercel's: "." is itself, "?", "*" or "+" after a group take the "/" before it too, "{...}" groups, ":name" is a segment.
  for (const source of ["/robots.txt", "/void/:rest(.*)?", "/a/(b)*", "/a/(b)+", "/a{b}", "/:name", "/a(b", "/a)b"]) {
    assert.throws(() => vercelSource(source), /^Error: Unsupported vercel\.json source: /, source);
  }
  assert.ok(vercelSource("/a-b_1/((?!x(?:/|$)).*)").test("/a-b_1/xy"));
});
