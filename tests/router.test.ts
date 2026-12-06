import assert from "node:assert/strict";
import { test } from "node:test";
import { ROUTE_PATHS, routeFromPath, routeOf } from "../src/router.js";

test("every route's canonical path round-trips through routeFromPath", () => {
  for (const [route, path] of Object.entries(ROUTE_PATHS)) {
    assert.equal(routeFromPath(path), route);
  }
});

test("trailing slashes resolve to the canonical route", () => {
  assert.equal(routeFromPath("/system/"), "overview");
  assert.equal(routeFromPath("/experience///"), "saturn");
  assert.equal(routeFromPath("/void/"), "signIn");
});

test("unknown paths (including the retired /home) fall back to Home", () => {
  for (const path of ["/nope", "/home", "/home/", "/home/extra", "/CONTACT", "/experience/edu", "/VOID", "/void/x"]) {
    assert.equal(routeFromPath(path), "earth");
  }
});

test("the root path is Home", () => {
  assert.equal(routeFromPath("/"), "earth");
});

test("the overview lives at /system", () => {
  assert.equal(routeFromPath("/system"), "overview");
});

test("the sign-in lives at /void, over the overview only", () => {
  assert.equal(ROUTE_PATHS.signIn, "/void");
  assert.equal(routeOf({ view: "overview", signIn: true }), "signIn");
  assert.equal(routeOf({ view: "overview", signIn: false }), "overview");
  assert.equal(routeOf({ view: "sun", signIn: false }), "sun");
  assert.equal(routeOf({ view: "sun", signIn: true }), "sun");
});
