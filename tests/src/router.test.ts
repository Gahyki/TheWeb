import assert from "node:assert/strict";
import { test } from "node:test";
import { ROUTE_PATHS, routeFromPath, routeOf } from "../../src/router.js";

test("every route's canonical path round-trips through routeFromPath", () => {
  for (const [route, path] of Object.entries(ROUTE_PATHS)) {
    assert.equal(routeFromPath(path), route);
  }
});

test("trailing slashes resolve to the canonical route", () => {
  assert.equal(routeFromPath("/system/"), "overview");
  assert.equal(routeFromPath("/experience///"), "saturn");
  assert.equal(routeFromPath("/sign-in/"), "blackHole");
});

test("unknown paths (including the retired /home) fall back to Home", () => {
  for (const path of ["/nope", "/home", "/home/", "/home/extra", "/CONTACT", "/experience/edu", "/SIGN-IN", "/sign-in/x", "/void", "/void/"]) {
    assert.equal(routeFromPath(path), "earth");
  }
});

test("the root path is Home", () => {
  assert.equal(routeFromPath("/"), "earth");
});

test("the overview lives at /system", () => {
  assert.equal(routeFromPath("/system"), "overview");
});

test("the black hole lives at /sign-in, over the overview only", () => {
  assert.equal(ROUTE_PATHS.blackHole, "/sign-in");
  assert.equal(routeOf({ view: "overview", blackHole: "collapsing" }), "blackHole");
  assert.equal(routeOf({ view: "overview", blackHole: "formed" }), "blackHole");
  assert.equal(routeOf({ view: "overview", blackHole: "off" }), "overview");
  assert.equal(routeOf({ view: "sun", blackHole: "off" }), "sun");
  assert.equal(routeOf({ view: "sun", blackHole: "formed" }), "sun");
});
