import assert from "node:assert/strict";
import { test } from "node:test";
import { DELETE_CONFIRM } from "../../../../src/contract/registration.js";
import { confirmsDelete } from "../../../../src/ui/landing/confirmDelete.js";

test("the contract's word confirms, in any case and with whitespace around it", () => {
  for (const typed of [DELETE_CONFIRM, "delete", "DELETE", "Delete", "dElEtE", "  delete ", "\tdelete\n", " delete "]) {
    assert.equal(confirmsDelete(typed), true, JSON.stringify(typed));
  }
});

test("anything else doesn't: empty, part of it, more than it, spaced inside, or look-alike letters", () => {
  for (const typed of ["", "   ", "delet", "deletee", "delete it", "de lete", "d-elete", "'delete'", "дelete", "ｄｅｌｅｔｅ", "yes"]) {
    assert.equal(confirmsDelete(typed), false, JSON.stringify(typed));
  }
});
