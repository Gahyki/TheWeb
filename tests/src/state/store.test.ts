import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { signInBeside, sunArmed, useSiteStore } from "../../../src/state/store.js";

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

test("the sun is armed only on the resting overview, black hole off", () => {
  resting();
  assert.equal(sunArmed(store()), true);
  for (const [label, change] of [
    ["a section", { view: "sun" }],
    ["a flight", { moving: true }],
    ["no WebGL", { degraded: true }],
    ["collapsing", { blackHole: "collapsing" }],
    ["formed", { blackHole: "formed" }],
  ] as const) {
    assert.equal(sunArmed({ ...store(), ...change }), false, label);
  }
});

test("a sun click opens the black hole once", () => {
  resting();
  useSiteStore.setState({ highlight: "sun", uiVisible: true });
  store().openBlackHole("sun");
  assert.partialDeepStrictEqual(store(), {
    view: "overview",
    viewSource: "user",
    seq: 4,
    highlight: null,
    moving: true,
    uiVisible: false,
    blackHole: "collapsing",
  });
  store().openBlackHole("sun");
  assert.equal(store().seq, 4);
});

test("a sun click is ignored unless armed", () => {
  onSection();
  store().openBlackHole("sun");
  assert.equal(store().blackHole, "off");
  assert.equal(store().view, "saturn");
  assert.equal(store().seq, 3);
});

test("history opens the black hole from a section, even mid-flight, but not twice", () => {
  onSection();
  useSiteStore.setState({ moving: true });
  store().openBlackHole("history");
  assert.equal(store().view, "overview");
  assert.equal(store().blackHole, "collapsing");
  assert.equal(store().seq, 4);
  const open = store();
  store().openBlackHole("history");
  assert.equal(store(), open);
});

test("history without a scene lands on the plain overview", () => {
  onSection();
  useSiteStore.setState({ degraded: true });
  store().openBlackHole("history");
  assert.equal(store().view, "overview");
  assert.equal(store().blackHole, "off");
  assert.equal(store().moving, false);
});

test("the black hole forms only while collapsing", () => {
  resting();
  store().blackHoleFormed();
  assert.equal(store().blackHole, "off");
  store().openBlackHole("sun");
  store().blackHoleFormed();
  assert.equal(store().blackHole, "formed");
});

test("closing re-forms the sun with a flight; closed, it does nothing", () => {
  resting();
  store().openBlackHole("sun");
  store().blackHoleFormed();
  useSiteStore.setState({ moving: false, uiVisible: true });
  store().closeBlackHole();
  assert.equal(store().blackHole, "off");
  assert.equal(store().view, "overview");
  assert.equal(store().seq, 5);
  assert.equal(store().moving, true);
  assert.equal(store().uiVisible, false);
  store().closeBlackHole();
  assert.equal(store().seq, 5);
});

test("navigating to the overview closes the black hole; at rest it is a no-op", () => {
  resting();
  store().navigate("overview");
  assert.equal(store().seq, 3);
  assert.equal(store().moving, false);

  store().openBlackHole("sun");
  store().blackHoleFormed();
  store().navigate("overview");
  assert.equal(store().blackHole, "off");
  assert.equal(store().seq, 5);
});

test("a tab while open flies to its section and turns the black hole off", () => {
  resting();
  store().openBlackHole("sun");
  store().navigate("sun");
  assert.equal(store().view, "sun");
  assert.equal(store().blackHole, "off");
});

test("losing the scene while open turns the black hole off, and a tab then swaps to its section", () => {
  resting();
  store().openBlackHole("sun");
  store().enterDegradedMode();
  assert.partialDeepStrictEqual(store(), { degraded: true, blackHole: "off", moving: false });
  store().navigate("sun");
  assert.partialDeepStrictEqual(store(), { view: "sun", blackHole: "off", moving: false });
});

test("scrolling never changes the view under the black hole; closed, it does", () => {
  for (const blackHole of ["collapsing", "formed"] as const) {
    useSiteStore.setState(initial, true);
    useSiteStore.setState({ view: "overview", blackHole, moving: true });
    store().setViewFromScroll("saturn");
    assert.equal(store().view, "overview", blackHole);
    assert.equal(store().focused, null, blackHole);
    assert.equal(store().blackHole, blackHole);
  }
  useSiteStore.setState({ blackHole: "off" });
  store().setViewFromScroll("saturn");
  assert.equal(store().view, "saturn");
});

test("the app host's landing keeps the black hole open: closing it, or re-picking the overview, does nothing until the landing ends", () => {
  resting();
  store().openBlackHole("sun");
  store().blackHoleFormed();
  useSiteStore.setState({ landing: { at: "/", menu: [{ path: "/sandbox", label: "Sandbox" }] } });
  const open = { view: "overview", blackHole: "formed", seq: 4 };
  store().closeBlackHole();
  assert.partialDeepStrictEqual(store(), open);
  store().navigate("overview");
  assert.partialDeepStrictEqual(store(), open);
  useSiteStore.setState({ landing: null });
  store().closeBlackHole();
  assert.partialDeepStrictEqual(store(), { blackHole: "off", seq: 5 });
});

test("while /void's check holds the form, closing the black hole still plays the way out, and ends the hold", () => {
  resting();
  store().openBlackHole("sun");
  store().blackHoleFormed();
  useSiteStore.setState({ landing: { at: "/void", menu: [] } });
  store().closeBlackHole();
  assert.partialDeepStrictEqual(store(), { blackHole: "off", moving: true, seq: 5, landing: null });
});

test("the sign-in sits beside the black hole except on upright phones", () => {
  assert.equal(signInBeside({ isMobile: false, shortLandscape: false }), true);
  assert.equal(signInBeside({ isMobile: false, shortLandscape: true }), true);
  assert.equal(signInBeside({ isMobile: true, shortLandscape: true }), true);
  assert.equal(signInBeside({ isMobile: true, shortLandscape: false }), false);
});
