/**
 * An app's sign-in request on its way through /sign-in: with no one signed in, the API's authorize sends the
 * browser to `/sign-in#continue=<request>`, and once an account is signed in the page sends it back there.
 * Only the exact form authorize writes is taken: its eight parameters in its order, each value percent-encoded.
 * Memory only: never in storage, the URL or the DOM.
 */

export const CONTINUE_FRAGMENT = "continue";
export const AUTHORIZE_PATH = "/api/oauth2/authorize";
/** The longest request authorize writes. */
export const MAX_CONTINUE = 6144;

export const CONTINUE_MESSAGES = {
  GOING_BACK: "Signed in. Going back to the app…",
  REFUSED: "This app's sign-in request isn't valid. Go back to the app and sign in from there again.",
} as const;

/** authorize's parameters, in its order; null values may be anything it encodes. */
export const CONTINUE_PARAMETERS: readonly (readonly [string, string | null])[] = [
  ["response_type", "code"],
  ["client_id", null],
  ["redirect_uri", null],
  ["scope", null],
  ["state", null],
  ["nonce", null],
  ["code_challenge", null],
  ["code_challenge_method", "S256"],
];

const SHAPE = new RegExp(`^[A-Za-z0-9._~%&=-]{1,${MAX_CONTINUE}}$`);
// RFC 3986's unreserved characters as they are, every other byte as %XX in upper case.
const VALUE = /^(?:[A-Za-z0-9._~-]|%[0-9A-F]{2})+$/;

/** The request in a `#continue=` value if authorize wrote it, else null. */
export function readContinue(value: string): string | null {
  if (!SHAPE.test(value)) {
    return null;
  }
  const parts = value.split("&");
  if (parts.length !== CONTINUE_PARAMETERS.length) {
    return null;
  }
  const exact = parts.every((part, index) => {
    const [name, fixed] = CONTINUE_PARAMETERS[index];
    const prefix = `${name}=`;
    const encoded = part.slice(prefix.length);
    return part.startsWith(prefix) && VALUE.test(encoded) && (fixed === null || encoded === fixed);
  });
  return exact ? value : null;
}

/** Whether `hash` names a request to continue, which may still be refused. */
export const isContinueFragment = (hash: string) => new RegExp(`^#${CONTINUE_FRAGMENT}(?:=|$)`).test(hash);

let held: { request: string | null } | null = null;

/** Holds the request in `hash` (`#continue=…`), or a refusal when it isn't authorize's. */
export function holdContinue(hash: string) {
  held = { request: readContinue(hash.slice(`#${CONTINUE_FRAGMENT}=`.length)) };
}

/** What a sign-in leads to: back to authorize with the held request, a refusal's text, or null with nothing held (the landing). */
export function afterSignIn(): { assign: string } | { refused: string } | null {
  if (held === null) {
    return null;
  }
  return held.request === null ? { refused: CONTINUE_MESSAGES.REFUSED } : { assign: `${AUTHORIZE_PATH}?${held.request}` };
}

/** Lets go of the held request, once it is used. */
export function dropContinue() {
  held = null;
}
