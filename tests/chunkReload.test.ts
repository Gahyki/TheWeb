import assert from "node:assert/strict";
import { test } from "node:test";
import { loadOrReloadOnce } from "../src/ui/signIn/chunkReload.js";

const CHUNK_ERROR = new TypeError("Failed to fetch dynamically imported module");
const MODULE = { default: "SignInDialog" };

type Blockable = "storage" | "getItem" | "setItem" | "removeItem";

function fakePage(blocked?: Blockable) {
  const items = new Map<string, string>();
  const guard = (name: Blockable) => {
    if (blocked === name) {
      throw new DOMException("blocked", "SecurityError");
    }
  };
  const page = {
    reloads: 0,
    checks: 0,
    siteUp: true,
    onCheck: () => {},
    answers: async () => {
      page.checks += 1;
      page.onCheck();
      return page.siteUp;
    },
    storage: () => {
      guard("storage");
      return {
        getItem: (key: string) => {
          guard("getItem");
          return items.get(key) ?? null;
        },
        setItem: (key: string, value: string) => {
          guard("setItem");
          items.set(key, value);
        },
        removeItem: (key: string) => {
          guard("removeItem");
          items.delete(key);
        },
      };
    },
    reload: () => {
      page.reloads += 1;
    },
  };
  return { page, items };
}

type FakePage = ReturnType<typeof fakePage>["page"];

const fail = () => Promise.reject(CHUNK_ERROR);
const succeed = () => Promise.resolve(MODULE);
const isChunkError = (error: unknown) => error === CHUNK_ERROR;

function openHole<T>(page: FakePage, load: () => Promise<T>, open: () => boolean = () => true) {
  return loadOrReloadOnce(load, open, page);
}

test("a failed chunk reloads the page once; failing again after that reload, it does not reload or check the site", async () => {
  const { page, items } = fakePage();
  await assert.rejects(openHole(page, fail), isChunkError);
  assert.equal(page.reloads, 1);
  assert.equal(page.checks, 1);
  assert.equal(items.size, 1);

  await assert.rejects(openHole(page, fail), isChunkError);
  assert.equal(page.reloads, 1);
  assert.equal(page.checks, 1);
});

test("a chunk that loads clears the flag, so a failure on a later open reloads again", async () => {
  const { page, items } = fakePage();
  await assert.rejects(openHole(page, fail), isChunkError);
  assert.equal(await openHole(page, succeed), MODULE);
  assert.equal(items.size, 0);

  await assert.rejects(openHole(page, fail), isChunkError);
  assert.equal(page.reloads, 2);
});

test("while the site does not answer, a failed chunk never reloads and keeps the one reload for a later open", async () => {
  const { page, items } = fakePage();
  page.siteUp = false;
  await assert.rejects(openHole(page, fail), isChunkError);
  assert.equal(page.checks, 1);
  assert.equal(page.reloads, 0);
  assert.equal(items.size, 0);

  page.siteUp = true;
  await assert.rejects(openHole(page, fail), isChunkError);
  assert.equal(page.reloads, 1);
});

test("a chunk that fails once the black hole has closed never checks the site or reloads, and keeps the one reload", async () => {
  const { page, items } = fakePage();
  let open = true;
  const loading = openHole(page, fail, () => open);
  open = false;
  await assert.rejects(loading, isChunkError);
  assert.equal(page.checks, 0);
  assert.equal(page.reloads, 0);
  assert.equal(items.size, 0);

  await assert.rejects(openHole(page, fail), isChunkError);
  assert.equal(page.reloads, 1);
});

test("a black hole that closes while the site check runs never reloads, and keeps the one reload", async () => {
  const { page, items } = fakePage();
  let open = true;
  page.onCheck = () => {
    open = false;
  };
  await assert.rejects(openHole(page, fail, () => open), isChunkError);
  assert.equal(page.checks, 1);
  assert.equal(page.reloads, 0);
  assert.equal(items.size, 0);

  page.onCheck = () => {};
  await assert.rejects(openHole(page, fail), isChunkError);
  assert.equal(page.reloads, 1);
});

test("when sessionStorage throws, a failed chunk rejects with its own error and never reloads", async () => {
  for (const blocked of ["storage", "getItem", "setItem"] as const) {
    const { page } = fakePage(blocked);
    await assert.rejects(openHole(page, fail), isChunkError, blocked);
    assert.equal(page.reloads, 0, blocked);
  }
});

test("when sessionStorage throws, a chunk that loads still loads", async () => {
  for (const blocked of ["storage", "removeItem"] as const) {
    assert.equal(await openHole(fakePage(blocked).page, succeed), MODULE, blocked);
  }
});
