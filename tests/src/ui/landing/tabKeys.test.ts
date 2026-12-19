import assert from "node:assert/strict";
import { test } from "node:test";
import { tabAfterKey } from "../../../../src/ui/landing/tabKeys.js";

test("the arrows move to the next or the previous tab and wrap around at both ends", () => {
  for (const [key, from, to] of [
    ["ArrowRight", 0, 1],
    ["ArrowRight", 1, 0],
    ["ArrowLeft", 1, 0],
    ["ArrowLeft", 0, 1],
  ] as const) {
    assert.equal(tabAfterKey(key, from, 2), to, `${key} from ${from}`);
  }
  assert.equal(tabAfterKey("ArrowRight", 1, 3), 2);
  assert.equal(tabAfterKey("ArrowLeft", 0, 3), 2);
});

test("Home and End move to the first and the last tab", () => {
  for (const from of [0, 1, 2]) {
    assert.equal(tabAfterKey("Home", from, 3), 0, `Home from ${from}`);
    assert.equal(tabAfterKey("End", from, 3), 2, `End from ${from}`);
  }
});

test("any other key moves nowhere, so it keeps its own meaning", () => {
  for (const key of ["ArrowUp", "ArrowDown", "Tab", "Enter", " ", "Escape", "PageDown", "a", "arrowright", "home"]) {
    assert.equal(tabAfterKey(key, 0, 2), null, key);
  }
});
