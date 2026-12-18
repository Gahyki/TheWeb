import assert from "node:assert/strict";
import { test } from "node:test";
import { checkHeaders, expectedHeaders, type Fetcher } from "../../scripts/headersCheck.js";
import { HOST_PAIRS } from "../../src/hosts.js";

const { site: SITE, app: APP } = HOST_PAIRS[0];
const SCRIPT = "/assets/index-a1.js";
const PAGE = `<!doctype html><html><head><script type="module" crossorigin src="${SCRIPT}"></script></head><body></body></html>`;

type Change = (url: URL, headers: Headers) => number | undefined;

/** Production as vercel.json says, with Vercel's own Cache-Control elsewhere, changed by `change` (which may give a status). */
function production(change: Change = () => undefined, page = PAGE) {
  const asked: string[] = [];
  const get: Fetcher = async (text) => {
    asked.push(text);
    const url = new URL(text);
    const headers = new Headers({ "Cache-Control": "public, max-age=0, must-revalidate" });
    for (const [key, value] of expectedHeaders(url.hostname, url.pathname)) {
      headers.set(key, value);
    }
    const status = change(url, headers) ?? 200;
    return { status, headers, text: async () => (url.pathname === "/" ? page : "") };
  };
  return { get, asked };
}

/** A change at `host` and `path` only; `edit` may give a status. */
const at =
  (host: string, path: string, edit: (headers: Headers) => unknown): Change =>
  (url, headers) => {
    const status = url.hostname === host && url.pathname === path ? edit(headers) : undefined;
    return typeof status === "number" ? status : undefined;
  };

test("headers:check passes on what vercel.json sets, and reads www's page, app's /sign-in and a script on both hosts", async () => {
  const { get, asked } = production();
  assert.deepEqual(await checkHeaders(get), []);
  assert.deepEqual(asked, [`https://${SITE}/`, `https://${APP}/sign-in`, `https://${SITE}${SCRIPT}`, `https://${APP}${SCRIPT}`]);
  assert.equal(expectedHeaders(APP, "/sign-in").get("X-Robots-Tag"), "noindex");
  assert.equal(expectedHeaders(SITE, SCRIPT).get("Cache-Control"), "public, max-age=31536000, immutable");
});

test("headers:check reports each way the web service's host rules can miss", async () => {
  const previewCsp = expectedHeaders("theweb-git-main-gahyki.vercel.app", "/").get("Content-Security-Policy") ?? "";
  const cases: [string, Change, RegExp][] = [
    ["www gets the preview's CSP", at(SITE, "/", (headers) => headers.set("Content-Security-Policy", previewCsp)), /www\.gahyki\.com\/: Content-Security-Policy/],
    ["app's /sign-in gets the preview's CSP", at(APP, "/sign-in", (headers) => headers.set("Content-Security-Policy", previewCsp)), /app\.gahyki\.com\/sign-in: Content-Security-Policy/],
    ["app's /sign-in loses noindex", at(APP, "/sign-in", (headers) => headers.delete("X-Robots-Tag")), /app\.gahyki\.com\/sign-in: X-Robots-Tag is missing/],
    ["www gets noindex", at(SITE, "/", (headers) => headers.set("X-Robots-Tag", "noindex")), /www\.gahyki\.com\/: X-Robots-Tag is "noindex", but vercel\.json sets none/],
    ["a script isn't kept a year", at(APP, SCRIPT, (headers) => headers.set("Cache-Control", "public, max-age=0, must-revalidate")), /index-a1\.js: Cache-Control/],
    ["two CSPs", at(SITE, SCRIPT, (headers) => headers.append("Content-Security-Policy", previewCsp)), /www\.gahyki\.com\/assets\/index-a1\.js: Content-Security-Policy/],
    ["/sign-in isn't served", at(APP, "/sign-in", () => 404), /app\.gahyki\.com\/sign-in answered 404/],
  ];
  for (const [name, change, problem] of cases) {
    const problems = await checkHeaders(production(change).get);
    assert.equal(problems.length, 1, `${name}: ${problems.join(" ")}`);
    assert.match(problems[0], problem, name);
  }
  assert.match((await checkHeaders(production(undefined, "<html></html>").get)).join(" "), /names no \/assets\/ script/);
});
