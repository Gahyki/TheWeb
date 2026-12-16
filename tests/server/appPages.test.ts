import assert from "node:assert/strict";
import { test } from "node:test";
import { APP_PAGES, type AppPage, menuFor, pageAt, type RankedRole, rankAtLeast } from "../../server/appPages.js";
import { ROUTE_PATHS } from "../../src/router.js";

const ROLES: RankedRole[] = ["member", "family", "owner"];

test("roles rank member, then family, then owner, and each opens its own rank and below", () => {
  const opened = Object.fromEntries(ROLES.map((role) => [role, ROLES.filter((minimum) => rankAtLeast(role, minimum))]));
  assert.deepEqual(opened, {
    member: ["member"],
    family: ["member", "family"],
    owner: ["member", "family", "owner"],
  });
});

test("the menu is each role's pages, in the list's order", () => {
  const pages: AppPage[] = [
    { path: "/a", label: "A", minimumRole: "owner" },
    { path: "/b", label: "B", minimumRole: "member" },
    { path: "/c", label: "C", minimumRole: "family" },
  ];
  assert.deepEqual(menuFor("member", pages), [{ path: "/b", label: "B" }]);
  assert.deepEqual(menuFor("family", pages), [
    { path: "/b", label: "B" },
    { path: "/c", label: "C" },
  ]);
  assert.deepEqual(menuFor("owner", pages), [
    { path: "/a", label: "A" },
    { path: "/b", label: "B" },
    { path: "/c", label: "C" },
  ]);
  assert.deepEqual(menuFor("owner", []), []);
});

test("a page is found only at its exact path", () => {
  assert.equal(pageAt("/sandbox")?.label, "Sandbox");
  for (const path of ["/sandbox/", "/Sandbox", "/sandbox/x", "sandbox", "/"]) {
    assert.equal(pageAt(path), undefined, path);
  }
});

test("today the sandbox is the first page, and every page opens for members", () => {
  assert.deepEqual(APP_PAGES[0], { path: "/sandbox", label: "Sandbox", minimumRole: "member" });
  assert.deepEqual(
    APP_PAGES.filter((page) => page.minimumRole !== "member"),
    [],
  );
});

test("no page sits at the landing, /void, the resume's paths or the API", () => {
  const taken = new Set([...Object.values(ROUTE_PATHS), "/home"]);
  for (const { path } of APP_PAGES) {
    assert.match(path, /^\/[a-z][a-z0-9-]*$/, path);
    assert.ok(!taken.has(path) && path !== "/api", path);
    assert.equal(APP_PAGES.filter((page) => page.path === path).length, 1, path);
  }
});
