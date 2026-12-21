import assert from "node:assert/strict";
import { test } from "node:test";
import { builtUrls, sameBuild, warm } from "../../src/warmHost.js";

const HERE = "https://www.gahyki.com";
const APP = "https://app.gahyki.com";

test("builtUrls: this page's built files, at the other host", () => {
  const files = ["/assets/index-a1.js", `${HERE}/assets/three-vendor-b2.js`, "/assets/index-c3.css"];
  assert.deepEqual(builtUrls(APP, files, HERE), [
    `${APP}/assets/index-a1.js`,
    `${APP}/assets/three-vendor-b2.js`,
    `${APP}/assets/index-c3.css`,
  ]);
});

test("builtUrls: only built files on this page's origin, each once: never dev sources, other origins or files outside /assets/", () => {
  const files = [
    "/src/main.tsx",
    "/@vite/client",
    "https://cdn.example/assets/x.js",
    "/other-assets/index-d4.js",
    "/assets/index-a1.js",
    "/assets/index-a1.js",
    "",
  ];
  assert.deepEqual(builtUrls(APP, files, HERE), [`${APP}/assets/index-a1.js`]);
});

test("sameBuild: the same built files, in any order or form, are the same build; a deploy's new ones are not", () => {
  const own = ["/assets/index-a1.js", "/assets/three-vendor-b2.js", "/assets/index-c3.css"];
  assert.equal(sameBuild(own, [`${HERE}/assets/index-c3.css`, "/assets/three-vendor-b2.js", "/assets/index-a1.js", "/src/x.ts"], HERE), true);
  assert.equal(sameBuild(own, ["/assets/index-a9.js", "/assets/three-vendor-b2.js", "/assets/index-c3.css"], HERE), false);
  assert.equal(sameBuild(own, ["/assets/index-a1.js", "/assets/three-vendor-b2.js"], HERE), false);
  assert.equal(sameBuild(own, [...own, "/assets/vendor-d4.js"], HERE), false);
  // Nothing to compare: a page that could not be read, or one with no built files (dev).
  assert.equal(sameBuild(own, [], HERE), false);
  assert.equal(sameBuild([], [], HERE), false);
});

/** A stand-in for the browser's PerformanceObserver: end(url) adds a resource timing entry for `url`. */
class Observer {
  static live = new Set<Observer>();
  constructor(private readonly callback: (entries: { getEntriesByName: (name: string) => unknown[] }) => void) {}
  observe() {
    Observer.live.add(this);
  }
  disconnect() {
    Observer.live.delete(this);
  }
  static end(url: string) {
    for (const observer of [...Observer.live]) {
      observer.callback({ getEntriesByName: (name) => (name === url ? [{}] : []) });
    }
  }
}

test("warm: asks once while an answer is on its way, and again once it has ended, whole, cut short or failed", async (t) => {
  const asked: string[] = [];
  let fail = false;
  t.mock.method(globalThis, "fetch", (url: string) => {
    asked.push(url);
    return fail ? Promise.reject(new TypeError("Failed to fetch")) : new Promise(() => {});
  });
  const real = globalThis.PerformanceObserver;
  globalThis.PerformanceObserver = Observer as unknown as typeof PerformanceObserver;
  t.after(() => {
    globalThis.PerformanceObserver = real;
  });
  const url = `${APP}/assets/three-vendor-b2.js`;

  const first = warm(url);
  assert.equal(warm(url), first);
  assert.deepEqual(asked, [url]);
  // Its resource timing entry, as for a whole body or one cut short.
  Observer.end(url);
  await first;
  assert.equal(Observer.live.size, 0, "its observer stops");

  fail = true;
  await warm(url);
  assert.deepEqual(asked, [url, url]);
  await warm(url);
  assert.deepEqual(asked, [url, url, url]);
});

test("warm: resolves, and never rejects, where the browser can't watch for its answer", async (t) => {
  t.mock.method(globalThis, "fetch", () => new Promise(() => {}));
  const real = globalThis.PerformanceObserver;
  globalThis.PerformanceObserver = class {
    observe() {
      throw new TypeError("resource is not a supported entry type");
    }
    disconnect() {}
  } as unknown as typeof PerformanceObserver;
  t.after(() => {
    globalThis.PerformanceObserver = real;
  });
  await warm(`${APP}/sign-in`);
});
