/**
 * Each invite link opened is a registration with its own id: its flow (the token and the steps so
 * far), then the new account's backup codes until its Sign in, so closing /sign-in loses neither.
 * Memory only: never in storage, the URL or the DOM.
 */

import { createMemberRegistration, type MemberRegistration } from "./memberRegistration.js";

type FinishedRegistration = { email: string; backupCodes: string[] };

let held: { id: number; flow: MemberRegistration } | null = null;
let finished: { id: number; registration: FinishedRegistration } | null = null;
let opened = 0;
const listeners = new Set<() => void>();

const changed = () => {
  for (const listener of listeners) {
    listener();
  }
};

/** A link opened, its token null if damaged: a new registration, which replaces any still at its invite. */
export function holdInviteToken(token: string | null) {
  opened += 1;
  held = { id: opened, flow: createMemberRegistration(token) };
  changed();
}

/** The registration /sign-in shows: the one whose codes are held, else the held link's; null for none. */
export const shownRegistration = () => finished?.id ?? held?.id ?? null;

/** Registration `id`'s flow while its link is held, else null. */
export const registrationFlowOf = (id: number) => (held?.id === id ? held.flow : null);

export const finishedRegistrationOf = (id: number) => (finished?.id === id ? finished.registration : null);

export function dropInviteToken(id: number) {
  if (held?.id === id) {
    held = null;
    changed();
  }
}

/** Swaps registration `id`'s used token for the new account's email and codes. */
export function holdFinishedRegistration(id: number, registration: FinishedRegistration) {
  if (held?.id === id) {
    held = null;
  }
  finished = { id, registration };
  changed();
}

/** Drops registration `id`'s token and codes: its Sign in. */
export function dropRegistration(id: number) {
  const ours = held?.id === id || finished?.id === id;
  if (held?.id === id) {
    held = null;
  }
  if (finished?.id === id) {
    finished = null;
  }
  if (ours) {
    changed();
  }
}

export function subscribeRegistration(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
