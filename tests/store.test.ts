import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { signInBeside, useSiteStore } from "../src/state/store.js";

const initial = useSiteStore.getState();

beforeEach(() => {
  useSiteStore.setState(initial, true);
});

const store = () => useSiteStore.getState();

function resting() {
  useSiteStore.setState({ view: "overview", moving: false, focused: null, seq: 3 });
}

function onSection() {
  useSiteStore.setState({ view: "saturn", focused: "saturn", moving: false, uiVisible: true, seq: 3 });
}

test("on the resting overview the sign-in opens in place, without a flight", () => {
  resting();
  store().openSignIn();
  assert.partialDeepStrictEqual(store(), {
    view: "overview",
    seq: 3,
    moving: false,
    signIn: true,
  });
});

test("history opens the sign-in from a section, even mid-flight, but not twice", () => {
  onSection();
  useSiteStore.setState({ moving: true });
  store().openSignIn();
  assert.equal(store().view, "overview");
  assert.equal(store().signIn, true);
  assert.equal(store().seq, 4);
  const open = store();
  store().openSignIn();
  assert.equal(store(), open);
});

test("history without a scene swaps to the overview at once, sign-in open", () => {
  onSection();
  useSiteStore.setState({ degraded: true });
  store().openSignIn();
  assert.equal(store().view, "overview");
  assert.equal(store().signIn, true);
  assert.equal(store().moving, false);
});

test("closing leaves the overview where it is; closed, it does nothing", () => {
  resting();
  store().openSignIn();
  store().closeSignIn();
  assert.equal(store().signIn, false);
  assert.equal(store().view, "overview");
  assert.equal(store().seq, 3);
  assert.equal(store().moving, false);
  const closed = store();
  store().closeSignIn();
  assert.equal(store(), closed);
});

test("navigating to the overview closes the sign-in; at rest it is a no-op", () => {
  resting();
  store().navigate("overview");
  assert.equal(store().seq, 3);
  assert.equal(store().moving, false);

  store().openSignIn();
  store().navigate("overview");
  assert.equal(store().signIn, false);
  assert.equal(store().seq, 3);
});

test("a tab while open flies to its section and closes the sign-in", () => {
  resting();
  store().openSignIn();
  store().navigate("sun");
  assert.equal(store().view, "sun");
  assert.equal(store().signIn, false);
});

test("without a scene, a tab while open swaps to its section and closes the sign-in", () => {
  resting();
  useSiteStore.setState({ degraded: true });
  store().openSignIn();
  store().navigate("sun");
  assert.partialDeepStrictEqual(store(), { view: "sun", signIn: false, moving: false });
});

test("scrolling never changes the view under the sign-in; closed, it does", () => {
  useSiteStore.setState({ view: "overview", signIn: true, moving: true });
  store().setViewFromScroll("saturn");
  assert.equal(store().view, "overview");
  assert.equal(store().focused, null);
  assert.equal(store().signIn, true);
  useSiteStore.setState({ signIn: false });
  store().setViewFromScroll("saturn");
  assert.equal(store().view, "saturn");
});

test("the sign-in sits at the side except on upright phones", () => {
  assert.equal(signInBeside({ isMobile: false, shortLandscape: false }), true);
  assert.equal(signInBeside({ isMobile: false, shortLandscape: true }), true);
  assert.equal(signInBeside({ isMobile: true, shortLandscape: true }), true);
  assert.equal(signInBeside({ isMobile: true, shortLandscape: false }), false);
});
