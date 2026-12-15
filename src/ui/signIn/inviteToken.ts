/**
 * The invite token from the link, then the new account's backup codes until the registration's
 * Sign in, so closing /void doesn't lose them. Memory only: never in storage, the URL or the DOM.
 */

export type FinishedRegistration = { email: string; backupCodes: string[] };

let held: string | null = null;
let finished: FinishedRegistration | null = null;
const listeners = new Set<() => void>();

const changed = () => {
  for (const listener of listeners) {
    listener();
  }
};

export function holdInviteToken(token: string) {
  held = token;
  changed();
}

export function heldInviteToken() {
  return held;
}

export function dropInviteToken() {
  if (held !== null) {
    held = null;
    changed();
  }
}

/** Swaps the used token for the new account's email and codes. */
export function holdFinishedRegistration(registration: FinishedRegistration) {
  held = null;
  finished = registration;
  changed();
}

export function heldFinishedRegistration() {
  return finished;
}

/** Drops the token and the codes: the registration's Sign in. */
export function dropRegistration() {
  if (held !== null || finished !== null) {
    held = null;
    finished = null;
    changed();
  }
}

/** For useSyncExternalStore: says whether a token or codes are held, not which. */
export const registrationHeld = () => held !== null || finished !== null;

export function subscribeInviteToken(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
