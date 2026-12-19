import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AUTHORIZE_PATH,
  afterSignIn,
  CONTINUE_MESSAGES,
  dropContinue,
  holdContinue,
  isContinueFragment,
  MAX_CONTINUE,
  readContinue,
} from "../../../../src/ui/signIn/continue.js";

/** What authorize writes for a checked request; backend/src/test/.../oidc/OidcPartsTest.kt pins the same text. */
const WRITTEN =
  "response_type=code&client_id=archive&redirect_uri=https%3A%2F%2Frp.example%2Fcb%3Fx%3D1&scope=openid%20email" +
  "&state=s%2Ft%26a%3Dte~d&nonce=n%2Bo%20n&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256";

/** The parameters of WRITTEN, each as authorize encodes it. */
const PARTS = WRITTEN.split("&");

const withPart = (index: number, part: string) => PARTS.map((each, at) => (at === index ? part : each)).join("&");

test("authorize's own request is taken as it is", () => {
  assert.equal(readContinue(WRITTEN), WRITTEN);
  const plain = withPart(3, "scope=openid");
  assert.equal(readContinue(plain), plain);
});

test("anything authorize doesn't write is refused", () => {
  const refused: Record<string, string> = {
    empty: "",
    "another order": [PARTS[1], PARTS[0], ...PARTS.slice(2)].join("&"),
    "a parameter missing": PARTS.slice(0, -1).join("&"),
    "one more": `${WRITTEN}&prompt=none`,
    "one repeated": [...PARTS.slice(0, -1), PARTS[4]].join("&"),
    "an empty value": withPart(4, "state="),
    "no value": withPart(4, "state"),
    "another response_type": withPart(0, "response_type=token"),
    "another challenge method": withPart(7, "code_challenge_method=plain"),
    "a raw colon and slash": withPart(2, "redirect_uri=https://rp.example/cb"),
    "a plus for a space": withPart(3, "scope=openid+email"),
    "lowercase hex": withPart(2, "redirect_uri=https%3a%2f%2frp.example%2fcb"),
    "a cut escape": withPart(4, "state=s%2"),
    "a stray percent": withPart(4, "state=50%"),
    "a fragment's own hash": `#${WRITTEN}`,
    "an extra ampersand": `${WRITTEN}&`,
    "a non-ASCII character": withPart(5, "nonce=é"),
  };
  for (const [what, value] of Object.entries(refused)) {
    assert.equal(readContinue(value), null, what);
  }
});

test("up to MAX_CONTINUE characters, the longest request authorize writes", () => {
  const withState = (length: number) => withPart(4, `state=${"a".repeat(length)}`);
  const longest = withState(MAX_CONTINUE - withState(0).length);
  assert.equal(longest.length, MAX_CONTINUE);
  assert.equal(readContinue(longest), longest);
  assert.equal(readContinue(withState(MAX_CONTINUE - withState(0).length + 1)), null, "one over");
});

test("only a fragment that starts with continue names one", () => {
  for (const hash of ["#continue=x", "#continue=", "#continue"]) {
    assert.equal(isContinueFragment(hash), true, hash);
  }
  for (const hash of ["", "#", "#continued=x", "#invite=x&continue=y", "#arrived=1", "continue=x"]) {
    assert.equal(isContinueFragment(hash), false, hash);
  }
});

test("a sign-in goes back to authorize with a held request, says why with a refused one, and lands with none", () => {
  dropContinue();
  assert.equal(afterSignIn(), null);
  holdContinue(`#continue=${WRITTEN}`);
  assert.deepEqual(afterSignIn(), { assign: `${AUTHORIZE_PATH}?${WRITTEN}` });
  assert.equal(AUTHORIZE_PATH, "/api/oauth2/authorize");
  for (const hash of ["#continue", "#continue=", `#continue=${WRITTEN}&invite=aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dE`]) {
    holdContinue(hash);
    assert.deepEqual(afterSignIn(), { refused: CONTINUE_MESSAGES.REFUSED }, hash);
  }
  dropContinue();
  assert.equal(afterSignIn(), null);
});
