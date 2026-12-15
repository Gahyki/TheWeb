/**
 * Each invite link opened is a registration with its own id: its token, then the new account's
 * backup codes until its Sign in, so closing /void doesn't lose them. Memory only: never in
 * storage, the URL or the DOM.
 */

type FinishedRegistration = { email: string; backupCodes: string[] };

// `token` null: the link's invite was damaged.
let held: { id: number; token: string | null } | null = null;
let finished: { id: number; registration: FinishedRegistration } | null = null;
let opened = 0;
const listeners = new Set<() => void>();

const changed = () => {
  for (const listener of listeners) {
    listener();
  }
};

/** A link opened: a new registration, which replaces any still at its invite. */
export function holdInviteToken(token: string | null) {
  opened += 1;
  held = { id: opened, token };
  changed();
}

/** The registration /void shows: the one whose codes are held, else the held link's; null for none. */
export const shownRegistration = () => finished?.id ?? held?.id ?? null;

/** Registration `id`'s token while it is held, else null. */
export const inviteTokenOf = (id: number) => (held?.id === id ? held.token : null);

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
