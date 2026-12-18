import assert from "node:assert/strict";
import { test } from "node:test";
import {
  dropInviteToken,
  dropRegistration,
  finishedRegistrationOf,
  holdFinishedRegistration,
  holdInviteToken,
  registrationFlowOf,
  shownRegistration,
  subscribeRegistration,
} from "../../../../src/ui/signIn/inviteToken.js";
import { REGISTER_MESSAGES } from "../../../../src/ui/signIn/memberRegistration.js";

const TOKEN = "aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dE";
const FINISHED = { email: "member@example.com", backupCodes: ["abcde-fghij"] };

/** Holds `token` and returns its registration's id. */
function open(token: string | null) {
  holdInviteToken(token);
  const id = shownRegistration();
  assert.ok(id !== null);
  return id;
}

test("a held link's flow reads back, the same each time, until it is dropped, and listeners hear each change", () => {
  const heard: (number | null)[] = [];
  const stop = subscribeRegistration(() => heard.push(shownRegistration()));
  assert.equal(shownRegistration(), null);

  const id = open(TOKEN);
  const flow = registrationFlowOf(id);
  assert.deepEqual(flow?.state, { step: "checking" });
  assert.equal(registrationFlowOf(id), flow, "so a reopened /sign-in goes on where it was");
  assert.equal(registrationFlowOf(id + 1), null);

  dropInviteToken(id);
  assert.equal(registrationFlowOf(id), null);
  assert.equal(shownRegistration(), null);
  dropInviteToken(id);
  assert.deepEqual(heard, [id, null], "dropping nothing tells no one");

  stop();
  dropInviteToken(open(TOKEN));
  assert.deepEqual(heard, [id, null], "an unsubscribed listener hears nothing");
});

test("each link is a new registration with its own token; the old one's drops leave the new flow", async (t) => {
  const first = open(TOKEN);
  const firstFlow = registrationFlowOf(first);
  const second = open(TOKEN.toLowerCase());
  const secondFlow = registrationFlowOf(second);
  assert.notEqual(second, first);
  assert.equal(registrationFlowOf(first), null);
  assert.ok(secondFlow && secondFlow !== firstFlow);
  const tokens: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    tokens.push(JSON.parse(String(init.body)).token);
    return Response.json({ email: FINISHED.email });
  });
  await secondFlow.check();
  assert.deepEqual(tokens, [TOKEN.toLowerCase()]);
  dropInviteToken(first);
  dropRegistration(first);
  holdFinishedRegistration(first, FINISHED);
  assert.equal(registrationFlowOf(second), secondFlow, "the old registration finishing keeps the new flow");
  assert.equal(shownRegistration(), first, "codes show before a newer link");
  dropRegistration(first);
  assert.equal(shownRegistration(), second, "then the newer link");
  dropRegistration(second);
  assert.equal(shownRegistration(), null);
});

test("a damaged link is a registration that starts ended", () => {
  const id = open(null);
  assert.deepEqual(registrationFlowOf(id)?.state, { step: "ended", error: REGISTER_MESSAGES.DAMAGED_LINK });
  dropInviteToken(id);
  assert.equal(shownRegistration(), null);
});

test("a finished registration swaps its flow for its codes, which only its Sign in drops", () => {
  const heard: (number | null)[] = [];
  const stop = subscribeRegistration(() => heard.push(shownRegistration()));
  const id = open(TOKEN);
  holdFinishedRegistration(id, FINISHED);
  assert.equal(registrationFlowOf(id), null);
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
