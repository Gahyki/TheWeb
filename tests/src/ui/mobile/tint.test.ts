import assert from "node:assert/strict";
import { test } from "node:test";
import { BODY_MAP, BODY_ORDER } from "../../../../src/scene/config.js";
import { TINT } from "../../../../src/ui/mobile/tint.js";

test("tab glyph tints match each body's color", () => {
  for (const id of BODY_ORDER) {
    assert.equal(TINT[id], `[--tint:${BODY_MAP[id].color}]`, id);
  }
});
