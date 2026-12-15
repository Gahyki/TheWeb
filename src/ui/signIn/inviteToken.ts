/** The invite token from the link, held in memory only: never in storage, the URL or the DOM. */

let held: string | null = null;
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

/** For useSyncExternalStore: says whether a token is held, not which. */
export const inviteHeld = () => held !== null;

export function subscribeInviteToken(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
