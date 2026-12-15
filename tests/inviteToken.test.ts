import assert from "node:assert/strict";
import { test } from "node:test";
import {
  dropInviteToken,
  heldInviteToken,
  holdInviteToken,
  inviteHeld,
  subscribeInviteToken,
} from "../src/ui/signIn/inviteToken.js";

const TOKEN = "aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dE";

test("a held token reads back until it is dropped, and listeners hear each change", () => {
  const heard: boolean[] = [];
  const stop = subscribeInviteToken(() => heard.push(inviteHeld()));
  assert.equal(heldInviteToken(), null);
  assert.equal(inviteHeld(), false);

  holdInviteToken(TOKEN);
  assert.equal(heldInviteToken(), TOKEN);
  assert.equal(inviteHeld(), true);

  dropInviteToken();
  assert.equal(heldInviteToken(), null);
  assert.equal(inviteHeld(), false);
  dropInviteToken();
  assert.deepEqual(heard, [true, false], "dropping nothing tells no one");

  stop();
  holdInviteToken(TOKEN);
  assert.deepEqual(heard, [true, false], "an unsubscribed listener hears nothing");
  dropInviteToken();
});

test("a second token replaces the first", () => {
  holdInviteToken(TOKEN);
  holdInviteToken(TOKEN.toLowerCase());
  assert.equal(heldInviteToken(), TOKEN.toLowerCase());
  dropInviteToken();
});
