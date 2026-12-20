import assert from "node:assert/strict";
import { test } from "node:test";
import { checkNames, NAME_MESSAGES, refusedName } from "../../../../src/ui/signIn/names.js";

test("both names come back trimmed; the first empty or over-long field, in the form's order, is refused", () => {
  assert.deepEqual(checkNames(" Ada\n", "\tLovelace "), { names: { firstName: "Ada", lastName: "Lovelace" } });
  assert.deepEqual(checkNames("x".repeat(100), "y".repeat(100)), { names: { firstName: "x".repeat(100), lastName: "y".repeat(100) } });
  assert.deepEqual(checkNames(" ", "y".repeat(101)), { error: NAME_MESSAGES.ENTER_FIRST, invalid: "firstName" });
  assert.deepEqual(checkNames("x".repeat(101), ""), { error: NAME_MESSAGES.TOO_LONG, invalid: "firstName" });
  assert.deepEqual(checkNames("Ada", " "), { error: NAME_MESSAGES.ENTER_LAST, invalid: "lastName" });
  assert.deepEqual(checkNames("Ada", ` ${"y".repeat(101)} `), { error: NAME_MESSAGES.TOO_LONG, invalid: "lastName" });
});

test("a refusal names a field only by its message's prefix", () => {
  for (const [message, field] of [
    ["[body.firstName] Invalid name", "firstName"],
    ["[body.lastName] Invalid name", "lastName"],
    ["[body.firstName] Invalid name; [body.lastName] Invalid name", "firstName"],
    ["[body.lastName] Invalid name; [body.firstName] Invalid name", "lastName"],
    ["[body.token] Invalid string; [body.firstName] Invalid name", null],
    ["[body] Unrecognized key", null],
    ["", null],
    [undefined, null],
    [null, null],
    [7, null],
    [["[body.firstName] Invalid name"], null],
  ] as const) {
    assert.equal(refusedName(message), field, JSON.stringify(message));
  }
});
