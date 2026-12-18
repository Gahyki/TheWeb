import assert from "node:assert/strict";
import { test } from "node:test";
import { APP_PAGES, type AppPage, menuFor, pageAt, rankAtLeast } from "../../server/appPages.js";
import { ACCOUNT_ROLES } from "../../server/registrationContract.js";
import { ROUTE_PATHS } from "../../src/router.js";

test("every account role is ranked: member, then premium, then owner, and each opens its own rank and below", () => {
  const opened = Object.fromEntries(
    ACCOUNT_ROLES.map((role) => [role, ACCOUNT_ROLES.filter((minimum) => rankAtLeast(role, minimum))]),
  );
  assert.deepEqual(opened, {
    member: ["member"],
    premium: ["member", "premium"],
    owner: ["member", "premium", "owner"],
  });
});

test("the menu is each role's pages, in the list's order, each as its card: a link to the page, its title and its line", () => {
  const pages: AppPage[] = [
    { path: "/a", label: "A", description: "Line A.", minimumRole: "owner" },
    { path: "/b", label: "B", description: "Line B.", minimumRole: "member" },
    { path: "/c", label: "C", description: "Line C.", minimumRole: "premium" },
  ];
  const card = (name: string) => ({ href: `/${name.toLowerCase()}`, label: name, description: `Line ${name}.` });
  assert.deepEqual(menuFor("member", pages), [card("B")]);
  assert.deepEqual(menuFor("premium", pages), [card("B"), card("C")]);
  assert.deepEqual(menuFor("owner", pages), [card("A"), card("B"), card("C")]);
  assert.deepEqual(menuFor("owner", []), []);
});

test("a page is found only at its exact path", () => {
  assert.equal(pageAt("/sandbox")?.label, "Sandbox");
  for (const path of ["/sandbox/", "/Sandbox", "/sandbox/x", "sandbox", "/"]) {
    assert.equal(pageAt(path), undefined, path);
  }
});

test("today the sandbox is the first page, and every page opens for members, so premium accounts see what members see", () => {
  assert.deepEqual(APP_PAGES[0], {
    path: "/sandbox",
    label: "Sandbox",
    description: "A starter page for experiments.",
    minimumRole: "member",
  });
  assert.deepEqual(
    APP_PAGES.filter((page) => page.minimumRole !== "member"),
    [],
  );
  assert.deepEqual(menuFor("premium"), menuFor("member"));
});

test("no page sits at the landing, /sign-in, the resume's paths or the API", () => {
  const taken = new Set([...Object.values(ROUTE_PATHS), "/home"]);
  for (const { path } of APP_PAGES) {
    assert.match(path, /^\/[a-z][a-z0-9-]*$/, path);
    assert.ok(!taken.has(path) && path !== "/api", path);
    assert.equal(APP_PAGES.filter((page) => page.path === path).length, 1, path);
  }
});

test("every page's card has a title of at most 16 characters and a line of at most 32, about one line each in a desktop or phone card", () => {
  for (const { path, label, description } of APP_PAGES) {
    for (const text of [label, description]) {
      // "." stops at a line break: one line, with no space at either end.
      assert.match(text, /^\S(?:.*\S)?$/, path);
    }
    // In a wide fallback font, about one line each in a desktop card from 769px wide, an upright 320px phone's, a touch
    // tablet's and a phone's on its side from 640px wide (on a 568px-wide one, the line can take two). Wide letters can
    // still wrap, so ui-tests/app-host/landing.spec.ts checks each page's card.
    assert.ok(label.length <= 16 && description.length <= 32, path);
  }
});
