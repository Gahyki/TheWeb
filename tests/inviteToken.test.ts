import assert from "node:assert/strict";
import { test } from "node:test";
import {
  dropInviteToken,
  dropRegistration,
  heldFinishedRegistration,
  heldInviteToken,
  holdFinishedRegistration,
  holdInviteToken,
  registrationHeld,
  subscribeInviteToken,
} from "../src/ui/signIn/inviteToken.js";

const TOKEN = "aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dE";

test("a held token reads back until it is dropped, and listeners hear each change", () => {
  const heard: boolean[] = [];
  const stop = subscribeInviteToken(() => heard.push(registrationHeld()));
  assert.equal(heldInviteToken(), null);
  assert.equal(registrationHeld(), false);

  holdInviteToken(TOKEN);
  assert.equal(heldInviteToken(), TOKEN);
  assert.equal(registrationHeld(), true);

  dropInviteToken();
  assert.equal(heldInviteToken(), null);
  assert.equal(registrationHeld(), false);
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

test("a finished registration swaps the token for its codes, which only the registration's Sign in drops", () => {
  const finished = { email: "member@example.com", backupCodes: ["abcde-fghij"] };
  const heard: boolean[] = [];
  const stop = subscribeInviteToken(() => heard.push(registrationHeld()));
  holdInviteToken(TOKEN);
  holdFinishedRegistration(finished);
  assert.equal(heldInviteToken(), null);
  assert.deepEqual(heldFinishedRegistration(), finished);
  assert.equal(registrationHeld(), true);
  dropInviteToken();
  assert.deepEqual(heldFinishedRegistration(), finished, "dropping the token keeps the codes");

  dropRegistration();
  assert.deepEqual([heldInviteToken(), heldFinishedRegistration(), registrationHeld()], [null, null, false]);
  dropRegistration();
  assert.deepEqual(heard, [true, true, false], "dropping nothing tells no one");
  stop();
});
