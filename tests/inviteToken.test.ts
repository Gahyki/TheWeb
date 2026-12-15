import assert from "node:assert/strict";
import { test } from "node:test";
import {
  dropInviteToken,
  dropRegistration,
  finishedRegistrationOf,
  holdFinishedRegistration,
  holdInviteToken,
  inviteTokenOf,
  shownRegistration,
  subscribeRegistration,
} from "../src/ui/signIn/inviteToken.js";

const TOKEN = "aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dE";
const FINISHED = { email: "member@example.com", backupCodes: ["abcde-fghij"] };

/** Holds `token` and returns its registration's id. */
function open(token: string | null) {
  holdInviteToken(token);
  const id = shownRegistration();
  assert.ok(id !== null);
  return id;
}

test("a held token reads back until it is dropped, and listeners hear each change", () => {
  const heard: (number | null)[] = [];
  const stop = subscribeRegistration(() => heard.push(shownRegistration()));
  assert.equal(shownRegistration(), null);

  const id = open(TOKEN);
  assert.equal(inviteTokenOf(id), TOKEN);
  assert.equal(inviteTokenOf(id + 1), null);

  dropInviteToken(id);
  assert.equal(inviteTokenOf(id), null);
  assert.equal(shownRegistration(), null);
  dropInviteToken(id);
  assert.deepEqual(heard, [id, null], "dropping nothing tells no one");

  stop();
  dropInviteToken(open(TOKEN));
  assert.deepEqual(heard, [id, null], "an unsubscribed listener hears nothing");
});

test("each link is a new registration; the old one's drops leave the new token", () => {
  const first = open(TOKEN);
  const second = open(TOKEN.toLowerCase());
  assert.notEqual(second, first);
  assert.equal(inviteTokenOf(first), null);
  assert.equal(inviteTokenOf(second), TOKEN.toLowerCase());
  dropInviteToken(first);
  dropRegistration(first);
  holdFinishedRegistration(first, FINISHED);
  assert.equal(inviteTokenOf(second), TOKEN.toLowerCase(), "the old registration finishing keeps the new token");
  assert.equal(shownRegistration(), first, "codes show before a newer link");
  dropRegistration(first);
  assert.equal(shownRegistration(), second, "then the newer link");
  dropRegistration(second);
  assert.equal(shownRegistration(), null);
});

test("a damaged link is a registration with no token", () => {
  const id = open(null);
  assert.equal(inviteTokenOf(id), null);
  dropInviteToken(id);
  assert.equal(shownRegistration(), null);
});

test("a finished registration swaps its token for its codes, which only its Sign in drops", () => {
  const heard: (number | null)[] = [];
  const stop = subscribeRegistration(() => heard.push(shownRegistration()));
  const id = open(TOKEN);
  holdFinishedRegistration(id, FINISHED);
  assert.equal(inviteTokenOf(id), null);
  assert.deepEqual(finishedRegistrationOf(id), FINISHED);
  assert.equal(finishedRegistrationOf(id + 1), null);
  assert.equal(shownRegistration(), id);
  dropInviteToken(id);
  assert.deepEqual(finishedRegistrationOf(id), FINISHED, "dropping the token keeps the codes");

  dropRegistration(id + 1);
  assert.deepEqual(finishedRegistrationOf(id), FINISHED, "another registration's Sign in keeps them");
  dropRegistration(id);
  assert.deepEqual([finishedRegistrationOf(id), shownRegistration()], [null, null]);
  dropRegistration(id);
  assert.deepEqual(heard, [id, id, null], "dropping nothing tells no one");
  stop();
});
