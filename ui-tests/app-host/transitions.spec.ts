import { expect, type Page, type Route } from "@playwright/test";
import { FADE_IN_MS, FADE_OUT_MS, UNSEEN_STOP_MS, WARM_WAIT_MS } from "../../src/curtain";
import { writeMarker } from "../../src/handOffMarker";
import { outwardAzimuth } from "../../src/scene/cameraMath";
import { BODY_MAP } from "../../src/scene/config";
import { signInFormSeconds } from "../../src/scene/infall";
import {
  clickSun,
  expectSectionShown,
  type Pose,
  recordSunFrames,
  type Sun,
  type SunFrame,
  tab,
  tapSun,
  waitForArmedSun,
  waitForArrival,
  waitForSunPhase,
} from "../helpers";
import { APP, newInvite, newMember, SITE } from "./accounts";
import {
  AFTER_TRANSITION,
  appsHeading,
  CHECKING,
  checkingShown,
  documentLoads,
  expectLanding,
  keep,
  readableText,
  recordChecking,
  signIn,
  test,
} from "./appHost";

/** The longest the app host holds /sign-in's form for /api/me (SignInDialog's CHECK_WAIT_SECONDS), in seconds of GSAP's clock. */
const HOLD_SECONDS = 5;

const on = (frames: SunFrame[], origin: string) => frames.filter((frame) => frame.origin === origin);
const between = (value: number) => value > 0 && value < 1;
const sizeOf = (page: Page) => page.viewportSize() ?? { width: 0, height: 0 };

/** Every frame each page of this tab draws from now on, on both hosts, into `frames`; `take()` brings it up to date. */
async function recordFrames(page: Page) {
  const drain = await recordSunFrames(page, { acrossPages: true });
  const frames: SunFrame[] = [];
  const take = async () => {
    frames.push(...(await drain()));
    return frames;
  };
  return { frames, take };
}

/** A fade of the black a page goes through when it moves to the other host's: from and to an opacity, over `ms`. */
type Fade = { origin: string; from: number; to: number; ms: number; at: number; end: "finished" | "cancelled" | null; endedAt: number | null };

/** Every fade of the black each page of this tab starts from now on, with when it started and how and when it ended. */
async function recordFades(page: Page) {
  const fades: Fade[] = [];
  await page.exposeBinding("__sendFade", (_source, fade: Fade) => {
    const known = fades.find(({ origin, at }) => origin === fade.origin && at === fade.at);
    if (known) {
      Object.assign(known, fade);
    } else {
      fades.push(fade);
    }
  });
  await page.addInitScript(() => {
    const send = (fade: Fade) => (window as unknown as { __sendFade: (fade: Fade) => void }).__sendFade(fade);
    const now = () => performance.timeOrigin + performance.now();
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (this: Element, keyframes, options) {
      const animation = animate.call(this, keyframes, options);
      if (this instanceof HTMLElement && this.dataset.curtain !== undefined) {
        const [from, to] = (keyframes as { opacity: number[] }).opacity;
        const fade: Fade = { origin: location.origin, from, to, ms: Number((options as KeyframeAnimationOptions).duration), at: now(), end: null, endedAt: null };
        send(fade);
        animation.finished.then(
          () => send({ ...fade, end: "finished", endedAt: now() }),
          () => send({ ...fade, end: "cancelled", endedAt: now() }),
        );
      }
      return animation;
    };
  });
  return fades;
}

/** The black's opacity on the page now. */
const black = (page: Page) =>
  page.evaluate(() => {
    const curtain = document.querySelector("[data-curtain]");
    return curtain ? getComputedStyle(curtain).opacity : null;
  });

/** Asserts the page shows no black over it, once it has taken it away. */
const expectNoBlack = (page: Page) => expect.poll(() => black(page), { message: "the black over the page", timeout: 10_000 }).toBe("0");

/**
 * Asserts `from` held its scene still from the end of its transition on, faded to black once that had ended and
 * before it asked for `to`'s page, and `to` faded in from its first frame; under reduced motion each cuts instead.
 */
function expectFades(fades: Fade[], frames: SunFrame[], from: string, to: string, reduced: boolean) {
  const held = fromEnd(frames, from);
  expect(held.length, `${from}'s frames from its end frame on`).toBeGreaterThan(1);
  expect(change(held, ({ scene }) => scene?.time), `${from}'s shader clock from its end frame on, s`).toBeLessThan(1e-4);
  const out = fades.filter(({ origin }) => origin === from);
  const into = fades.filter(({ origin }) => origin === to);
  const shape = ({ from, to, ms, end }: Fade) => ({ from, to, ms, end });
  if (reduced) {
    expect([...out, ...into].map(shape), "fades under reduced motion").toEqual([]);
    return;
  }
  expect(out.map(shape), `${from}'s fade to black`).toEqual([{ from: 0, to: 1, ms: FADE_OUT_MS, end: "finished" }]);
  expect(into.map(shape), `${to}'s fade in`).toEqual([{ from: 1, to: 0, ms: FADE_IN_MS, end: "finished" }]);
  const drawn = on(frames, from);
  const lastMoving = drawn.filter(({ pose }) => pose?.moving).at(-1);
  const asked = drawn.find(({ leaving }) => leaving);
  expect(out[0].at, `${from}'s fade starts once its transition has ended`).toBeGreaterThanOrEqual(lastMoving?.at ?? Number.NaN);
  expect(out[0].endedAt, `${from}'s fade ends before it asks for ${to}'s page`).toBeLessThan(asked?.at ?? Number.NaN);
  const [first, second] = on(frames, to);
  expect(into[0].at, `${to}'s fade in starts at its first frame`).toBeGreaterThanOrEqual(first?.at ?? Number.NaN);
  expect(into[0].at, `${to}'s fade in starts before its second frame`).toBeLessThan(second?.at ?? Number.NaN);
}

/** Resolves once `ready()` holds, or after 10 s, so a stuck page fails on the assertions that follow. */
async function until(ready: () => Promise<boolean>) {
  for (const deadline = Date.now() + 10_000; Date.now() < deadline && !(await ready()); ) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** `origin`'s frames from its end frame on: its first once its transition ended, when it asks for the other host's page. */
function fromEnd(frames: SunFrame[], origin: string) {
  const drawn = on(frames, origin);
  const lastMoving = drawn.reduce((at, frame, index) => (frame.pose?.moving ? index : at), -1);
  return lastMoving < 0 ? [] : drawn.slice(lastMoving + 1);
}

const endOn = (frames: SunFrame[], origin: string) => fromEnd(frames, origin).at(0);

/**
 * Holds the page change to `url` until the page it leaves, on `origin`, has drawn more than 8 frames since it asked:
 * so it would show any motion once it asked, and the other host's page opens well after that page asked for it. The
 * early fetch of the same address goes through.
 */
async function holdForEnd(page: Page, url: string, origin: string, take: () => Promise<SunFrame[]>) {
  await page.route(url, async (route) => {
    if (route.request().isNavigationRequest()) {
      await until(async () => on(await take(), origin).filter(({ leaving }) => leaving).length > 8);
    }
    await route.continue();
  });
}

/** Holds every page change matching `url` until `release()`; while one is held, page.evaluate and CDP's Runtime wait as long. */
async function hold(page: Page, url: string) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let asked = false;
  await page.route(url, async (route) => {
    if (route.request().isNavigationRequest()) {
      asked = true;
      await held;
    }
    await route.continue().catch(() => {});
  });
  return { asked: () => asked, release };
}

/**
 * On the first frame where the camera flies to `view` (or, for "collapsing", the sun has started to collapse), presses
 * Escape, opens a fragment (`#...`) over the page, or clicks the tab `key`: always mid-transition, however fast the frames come.
 */
function midTransition(page: Page, view: string, key: string) {
  return page.evaluate(
    ([view, key]) =>
      new Promise<void>((resolve) => {
        const act = () => {
          const { __pose: pose, __sun: sun } = window as unknown as { __pose?: Pose; __sun?: Sun };
          const ready = view === "collapsing" ? sun?.phase === "collapsing" && sun.progress > 0 : pose?.view === view && pose.moving;
          if (!ready) {
            requestAnimationFrame(act);
            return;
          }
          if (key === "Escape") {
            window.dispatchEvent(new KeyboardEvent("keydown", { key }));
          } else if (key.startsWith("#")) {
            window.location.hash = key;
          } else {
            const tabs = document.querySelectorAll<HTMLButtonElement>('nav[aria-label="Sections"] button');
            [...tabs].find((button) => button.textContent === key)?.click();
          }
          resolve();
        };
        act();
      }),
    [view, key],
  );
}

/** The most `value` changes over `frames` from the first frame's; NaN when a frame lacks it. */
function change(frames: SunFrame[], value: (frame: SunFrame) => number | undefined) {
  const start = value(frames[0]) ?? Number.NaN;
  return Math.max(...frames.map((frame) => Math.abs((value(frame) ?? Number.NaN) - start)));
}

/** The idle drift's largest turn in one frame: its fastest rate, 0.03 rad/s, over the 50 ms a frame's step is capped at. */
const DRIFT_STEP = 0.03 * 0.05;

/**
 * Asserts the camera holds over `frames`: never a settle or a second flight. At a section its angle holds; over the
 * overview it may drift as the idle overview does, about the sun, which then holds its place on screen, and never
 * turns further in one frame than the drift's capped step.
 */
function expectStill(frames: SunFrame[], label: string) {
  const [first] = frames;
  const turns = frames.slice(1).map(({ pose }, index) => Math.abs((pose?.azimuth ?? Number.NaN) - (frames[index].pose?.azimuth ?? Number.NaN)));
  expect(Math.max(0, ...turns), `${label}: the camera's largest turn in one frame, rad`).toBeLessThan(DRIFT_STEP + 1e-5);
  const distance = change(frames, ({ pose }) => pose?.radius) / (first.pose?.radius ?? Number.NaN);
  expect(distance, `${label}: the camera's change in distance`).toBeLessThan(0.005);
  expect(change(frames, ({ pose }) => pose?.elevation), `${label}: the camera's change in height, rad`).toBeLessThan(0.005);
  expect(change(frames, ({ r }) => r) / first.r, `${label}: the sun's change in size`).toBeLessThan(0.02);
  expect(change(frames, ({ dim }) => dim?.sun), `${label}: the sun's change in brightness`).toBeLessThan(0.005);
  expect(change(frames, ({ dim }) => dim?.orbits), `${label}: the orbit lines' change in brightness`).toBeLessThan(0.005);
  if (first.pose?.view === "overview") {
    const moved = Math.max(...frames.map(({ x, y }) => Math.hypot(x - first.x, y - first.y)));
    expect(moved, `${label}: the sun moved on screen, px`).toBeLessThan(10);
  } else {
    expect(change(frames, ({ pose }) => pose?.azimuth), `${label}: the camera's turn, rad`).toBeLessThan(0.01);
  }
}

/** Asserts the page on `origin` asked for the other host's page only once its transition had ended. */
function expectAskedAtEnd(frames: SunFrame[], origin: string) {
  const drawn = on(frames, origin);
  expect(drawn.filter(({ leaving }) => leaving).length, `${origin}'s frames once it asked`).toBeGreaterThan(0);
  expect(drawn.filter(({ leaving, pose }) => leaving && pose?.moving), `${origin}'s frames still moving once it asked`).toEqual([]);
}

/**
 * Asserts `to`'s first frame is the last frame `from` drew: the same scene and clocks, to the marker's five decimals, the
 * camera where it was, no brighter, and the sun and Earth where they were while on screen. Off screen, a point near the
 * camera's plane would leap at a hair's move.
 */
function expectContinued(frames: SunFrame[], from: string, to: string, { width, height }: { width: number; height: number }) {
  const last = on(frames, from).at(-1);
  const [first] = on(frames, to);
  expect(last, `${from}'s last frame`).toBeDefined();
  expect(first, `${to}'s first frame`).toBeDefined();
  if (!last || !first) {
    return;
  }
  const rise = (value: (frame: SunFrame) => number | undefined) => (value(first) ?? Number.NaN) - (value(last) ?? Number.NaN);
  const gap = (value: (frame: SunFrame) => number | undefined) => Math.abs(rise(value));
  expect(first.scene?.seed, "the scene's seed").toBe(last.scene?.seed);
  expect(gap(({ scene }) => scene?.t), "the orbit clock's change at the switch").toBeLessThan(1e-4);
  expect(gap(({ scene }) => scene?.time), "the shader clock's change at the switch, s").toBeLessThan(1e-4);
  expect(gap(({ scene }) => scene?.disk), "the disk's turn at the switch").toBeLessThan(1e-4);
  expect(gap(({ pose }) => pose?.azimuth), "the camera's turn at the switch, rad").toBeLessThan(1e-4);
  expect(gap(({ pose }) => pose?.radius) / (last.pose?.radius ?? Number.NaN), "the camera's change in distance at the switch").toBeLessThan(0.001);
  expect(gap(({ pose }) => pose?.elevation), "the camera's change in height at the switch, rad").toBeLessThan(0.001);
  expect(gap(({ scene }) => scene?.compose), "the framing's change at the switch").toBeLessThan(1e-4);
  expect(gap(({ r }) => r) / last.r, "the sun's change in size at the switch").toBeLessThan(0.02);
  expect(rise(({ dim }) => dim?.sun), "the sun brightening at the switch").toBeLessThan(0.005);
  expect(rise(({ dim }) => dim?.orbits), "the orbit lines brightening at the switch").toBeLessThan(0.005);
  const shown = ({ x, y }: { x: number; y: number }) => x >= 0 && x <= width && y >= 0 && y <= height;
  if (shown(last) && shown(first)) {
    expect(Math.hypot(first.x - last.x, first.y - last.y), "the sun's jump at the switch, px").toBeLessThan(4);
  }
  if (shown(last.earth) && shown(first.earth)) {
    expect(Math.hypot(first.earth.x - last.earth.x, first.earth.y - last.earth.y), "Earth's jump at the switch, px").toBeLessThan(6);
  }
}

/** Asserts the site's frames show the collapse at /system up to the formed hole, and no sign-in form. */
function expectCollapseOnSite(frames: SunFrame[]) {
  const site = on(frames, SITE);
  expect(site.filter(({ path }) => path !== "/system"), "site frames away from /system").toEqual([]);
  expect(site.filter(({ progress }) => between(progress)).length, "collapse frames on the site").toBeGreaterThan(0);
  expect(site.filter(({ infall }) => between(infall)).length, "planets falling on the site").toBeGreaterThan(0);
  expect(site.at(-1), "the site's last frame").toMatchObject({ phase: "formed", progress: 1, infall: 1 });
  expect(site.filter(({ form }) => form !== "none"), "a sign-in form on the site").toEqual([]);
}

/** Asserts every frame of the app host's /sign-in shows the hole already formed, with the camera still. */
function expectFormedOnApp(frames: SunFrame[]) {
  const app = on(frames, APP);
  expect(app.length, "frames on the app host").toBeGreaterThan(0);
  expect(
    app.filter(({ phase, progress, infall, pose }) => phase !== "formed" || progress !== 1 || infall !== 1 || pose?.moving),
    "app frames not formed and still",
  ).toEqual([]);
  expect(app.filter(({ hole }) => hole === false), "app frames without the ring and disk").toEqual([]);
  expectStill(app, "the app host's /sign-in");
}

/** Asserts the app host's frames show the restore and the flight to `view` at /sign-in, up to its end. */
function expectWayOutOnApp(frames: SunFrame[], view: string) {
  const app = on(frames, APP);
  expect(app.filter(({ path }) => path !== "/sign-in"), "app frames away from /sign-in").toEqual([]);
  expect(app.filter(({ progress }) => between(progress)).length, "re-forming frames on the app host").toBeGreaterThan(0);
  expect(app.filter(({ infall }) => between(infall)).length, "planets back out on the app host").toBeGreaterThan(0);
  expect(app.filter(({ pose }) => pose?.view === view && pose.moving).length, "flight frames on the app host").toBeGreaterThan(0);
  expect(endOn(frames, APP), "the app host's end frame").toMatchObject({ pose: { view }, phase: "idle" });
}

/** Asserts the site's page opened arrived at `view`, with `moons` lit: never a flight, with the camera still. */
function expectArrivedOnSite(frames: SunFrame[], view: string, moons: number) {
  const site = on(frames, SITE);
  expect(site.length, "frames on the site").toBeGreaterThan(0);
  expect(site.filter(({ pose }) => pose?.view !== view || pose.moving), `site frames not settled on ${view}`).toEqual([]);
  expect(site.filter(({ pose }) => pose?.moons !== moons), `site frames without ${moons} for the moons`).toEqual([]);
  expectStill(site, `the site at ${view}`);
}

/** The sun on the site's /system, then Experience on the app host's /sign-in, each checked from end to end. */
async function bothWays(page: Page, press: (target: "sun" | "tab") => Promise<void>, timeout: { timeout: number }) {
  const { frames, take } = await recordFrames(page);
  const fades = await recordFades(page);
  const faded = async () => {
    await expectNoBlack(page);
    await expect.poll(() => fades.every(({ end }) => end !== null), { message: "a fade that never ended" }).toBe(true);
  };
  await page.goto(`${SITE}/system`);
  await waitForArrival(page, "overview", timeout.timeout);
  const reduced = await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches);
  await holdForEnd(page, `${APP}/sign-in`, SITE, take);
  await take();
  frames.length = 0;
  await press("sun");
  await expect(page).toHaveURL(`${APP}/sign-in`, timeout);
  await waitForSunPhase(page, "formed", timeout.timeout);
  await faded();
  await take();
  expectCollapseOnSite(frames);
  expectAskedAtEnd(frames, SITE);
  expectFormedOnApp(frames);
  expectContinued(frames, SITE, APP, sizeOf(page));
  expectFades(fades, frames, SITE, APP, reduced);

  frames.length = 0;
  fades.length = 0;
  await holdForEnd(page, `${SITE}/experience`, APP, take);
  await press("tab");
  await expect(page).toHaveURL(`${SITE}/experience`, timeout);
  await expectSectionShown(page, "saturn");
  await faded();
  await take();
  expectWayOutOnApp(frames, "saturn");
  expectAskedAtEnd(frames, APP);
  expectArrivedOnSite(frames, "saturn", 1);
  expectContinued(frames, APP, SITE, sizeOf(page));
  expectFades(fades, frames, APP, SITE, reduced);
}

/** The pill on the app host's /sign-in, then the site's /system, each checked from end to end. */
async function pill(page: Page, timeout: { timeout: number }) {
  const { frames, take } = await recordFrames(page);
  await page.goto(`${APP}/sign-in`);
  await waitForSunPhase(page, "formed", timeout.timeout);
  await take();
  frames.length = 0;
  await holdForEnd(page, `${SITE}/system`, APP, take);
  await page.getByRole("button", { name: /to system/ }).click();
  await expect(page).toHaveURL(`${SITE}/system`, timeout);
  await waitForArrival(page, "overview", timeout.timeout);
  await waitForArmedSun(page);
  await take();
  const app = on(frames, APP);
  expect(app.filter(({ progress }) => between(progress)).length, "re-forming frames on the app host").toBeGreaterThan(0);
  expect(endOn(frames, APP), "the app host's end frame").toMatchObject({ phase: "idle" });
  expectAskedAtEnd(frames, APP);
  expectArrivedOnSite(frames, "overview", 0);
  expectContinued(frames, APP, SITE, sizeOf(page));
}

test("the sun on the site collapses there, then the app host's /sign-in opens where it ended", async ({ page }) => {
  const { frames, take } = await recordFrames(page);
  await page.goto(`${SITE}/system`);
  await waitForArrival(page, "overview");
  const entries = await page.evaluate(() => history.length);
  await holdForEnd(page, `${APP}/sign-in`, SITE, take);
  await take();
  frames.length = 0;
  await clickSun(page);
  await expect(page).toHaveURL(`${APP}/sign-in`, AFTER_TRANSITION);
  await waitForSunPhase(page, "formed");
  await expect(page.getByRole("dialog", { name: "Sign in" }).getByLabel("Email")).toBeFocused();
  expect(await page.evaluate(() => history.length), "one new entry, the marker's taken out of it").toBe(entries + 1);
  await take();
  expectCollapseOnSite(frames);
  expectAskedAtEnd(frames, SITE);
  expectFormedOnApp(frames);
  expectContinued(frames, SITE, APP, sizeOf(page));
});

test("while /api/me never answers, the app host's /sign-in opened from the sun holds its form and the resume's tabs past the way in's time, until the hold's cap on GSAP's clock", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const { frames, take } = await recordFrames(page);
  let me: Route | undefined;
  await page.route(`${APP}/api/me`, (route) => {
    me = route;
  });
  await page.goto(`${SITE}/system`);
  await waitForArrival(page, "overview");
  await clickSun(page);
  await expect(page).toHaveURL(`${APP}/sign-in`, AFTER_TRANSITION);
  await waitForSunPhase(page, "formed");
  const form = page.getByRole("dialog", { name: "Sign in" });
  await expect(form).toHaveAttribute("inert", "");
  await expect(page.getByRole("navigation", { name: "Sections" })).toHaveCount(0);
  const email = form.getByLabel("Email");
  // A ceiling: the cap runs on GSAP's clock, which slow frames hold back.
  await expect(email).toBeFocused({ timeout: 90_000 });
  expect(await email.evaluate((field) => field.closest("[inert]") === null), "the form takes input").toBe(true);
  await expect(page.getByRole("navigation", { name: "Sections" })).toBeVisible();
  expect(me, "/api/me asked").toBeDefined();
  await take();
  const held = on(frames, APP).filter(({ clock }) => clock < HOLD_SECONDS);
  expect(held.filter(({ clock }) => clock >= signInFormSeconds(false)).length, "app frames past the way in's form time").toBeGreaterThan(0);
  expect(held.filter(({ form }) => form === "inert").length, "frames with the form held before the cap").toBeGreaterThan(1);
  expect(held.filter(({ form }) => form === "live"), "a live form before the cap").toEqual([]);
  // The cap starts as the page opens, and one frame adds at most 0.1 s to GSAP's clock.
  const firstLive = on(frames, APP).find(({ form }) => form === "live");
  expect(firstLive?.clock, "the first live frame, on GSAP's clock").toBeLessThan(HOLD_SECONDS + 1);
  await me?.abort();
});

test("signed in, the sun on the site collapses there, then the app host's /sign-in shows neither the form nor the resume's tabs until /api/me answers, only that it checks, and goes on to the landing at / in the same page", async ({
  page,
}) => {
  const member = await newMember();
  await recordChecking(page);
  await page.goto(`${APP}/sign-in`);
  await waitForSunPhase(page, "formed");
  await signIn(page, member);
  await expectLanding(page, member, "Member");

  const { frames, take } = await recordFrames(page);
  await page.goto(`${SITE}/system`);
  await waitForArrival(page, "overview");
  await holdForEnd(page, `${APP}/sign-in`, SITE, take);
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`${APP}/api/me`, async (route) => {
    await held;
    await route.continue();
  });
  const loads = documentLoads(page);
  await clickSun(page);
  await expect(page).toHaveURL(`${APP}/sign-in`, AFTER_TRANSITION);
  await waitForSunPhase(page, "formed");
  // Past the time the way in would show the form, on the page's GSAP clock: the hold lasts until the answer.
  await until(async () => on(await take(), APP).some(({ clock }) => clock >= signInFormSeconds(false)));
  const form = page.getByRole("dialog", { name: "Sign in" });
  await expect(form).toHaveAttribute("inert", "");
  await expect(page.getByRole("navigation", { name: "Sections" })).toHaveCount(0);
  await expect(page.locator("[data-closer]")).toHaveCount(0);
  await expect.poll(() => readableText(page), { message: "the hold's status, outside the inert form" }).toContain(CHECKING);
  const unanswered = on(await take(), APP).length;

  release();
  await expectLanding(page, member, "Member");
  await expect(appsHeading(page)).toBeFocused();
  expect(await readableText(page)).not.toContain(CHECKING);
  expect(await checkingShown(page), "set once, in a line already on the page").toEqual(["later"]);
  expect(
    loads.map((url) => url.split("#")[0]),
    "one page load, the app host's /sign-in",
  ).toEqual([`${APP}/sign-in`]);
  await take();
  expectCollapseOnSite(frames);
  expectAskedAtEnd(frames, SITE);
  expectFormedOnApp(frames);
  expectContinued(frames, SITE, APP, sizeOf(page));
  const early = on(frames, APP).slice(0, unanswered);
  expect(early.filter(({ clock }) => clock >= signInFormSeconds(false)).length, "app frames past the way in's form time before /api/me answered").toBeGreaterThan(0);
  expect(early.filter(({ form }) => form === "live"), "a live form before /api/me answered").toEqual([]);
});

test("a tab on the app host's /sign-in plays the way out there, then the site opens arrived at that section, where it ended", async ({
  page,
}) => {
  const { frames, take } = await recordFrames(page);
  await page.goto(`${APP}/sign-in`);
  await waitForSunPhase(page, "formed");
  await take();
  frames.length = 0;
  const entries = await page.evaluate(() => history.length);
  await holdForEnd(page, `${SITE}/experience`, APP, take);
  await tab(page, "Experience").click();
  await expect(page).toHaveURL(`${SITE}/experience`, AFTER_TRANSITION);
  await expectSectionShown(page, "saturn");
  await expect(tab(page, "Experience")).toHaveAttribute("aria-current", "page");
  expect(await page.evaluate(() => history.length), "one new entry, the marker's taken out of it").toBe(entries + 1);
  await take();
  expectWayOutOnApp(frames, "saturn");
  expectAskedAtEnd(frames, APP);
  expectArrivedOnSite(frames, "saturn", 1);
  expectContinued(frames, APP, SITE, sizeOf(page));
});

for (const { change, key, path } of [
  { change: "another tab", key: "GitHub", path: "/github" },
  { change: "Escape", key: "Escape", path: "/system" },
]) {
  test(`${change} during the way out of the app host's /sign-in changes where it goes, and the site opens only there`, async ({
    page,
  }) => {
    const asked: string[] = [];
    page.on("request", (request) => {
      if (request.isNavigationRequest() && request.url().startsWith(SITE)) {
        asked.push(new URL(request.url()).pathname);
      }
    });
    await page.goto(`${APP}/sign-in`);
    await waitForSunPhase(page, "formed");
    const changed = midTransition(page, "saturn", key);
    await tab(page, "Experience").click();
    await changed;
    await expect(page).toHaveURL(`${SITE}${path}`, AFTER_TRANSITION);
    expect(asked, "the site's pages asked for").toEqual([path]);
  });
}

test("an invite link opened over the app host's /sign-in during the way out takes the page back into the black hole, with the registration", async ({
  page,
}) => {
  const asked: string[] = [];
  page.on("request", (request) => {
    if (request.isNavigationRequest() && request.url().startsWith(SITE)) {
      asked.push(request.url());
    }
  });
  const invite = await newInvite();
  await page.goto(`${APP}/sign-in`);
  await waitForSunPhase(page, "formed");
  const opened = midTransition(page, "saturn", `#invite=${invite.token}`);
  await tab(page, "Experience").click();
  await opened;
  await expect(page.getByRole("dialog", { name: "Create account" }).getByLabel("Email")).toHaveValue(invite.email, AFTER_TRANSITION);
  await waitForSunPhase(page, "formed");
  await expect(page).toHaveURL(`${APP}/sign-in`);
  expect(asked, "the site's pages asked for").toEqual([]);
});

test("an invite link opened over the app host's /sign-in once it has asked for the site stops that page, and keeps the registration", async ({
  page,
}) => {
  const stopped: string[] = [];
  page.on("requestfailed", (request) => {
    if (request.isNavigationRequest() && request.url().startsWith(SITE)) {
      stopped.push(request.url());
    }
  });
  const invite = await newInvite();
  await page.goto(`${APP}/sign-in`);
  await waitForSunPhase(page, "formed");
  // The link opens in this tab, so only the fragment changes, soon after the page asks for the site's. Set from the
  // page itself, since nothing from outside reaches it while that page change is held.
  await page.evaluate((hash) => {
    let opened = false;
    navigation.addEventListener("navigate", (event) => {
      if (!opened && !event.destination.sameDocument) {
        opened = true;
        setTimeout(() => {
          window.location.hash = hash;
        }, 300);
      }
    });
  }, `#invite=${invite.token}`);
  const site = await hold(page, `${SITE}/**`);
  try {
    await tab(page, "Experience").click();
    await expect.poll(site.asked, { message: "the app host never asked for the site", ...AFTER_TRANSITION }).toBe(true);
    await expect.poll(() => stopped.length, { message: "the page change to the site never stopped", timeout: 10_000 }).toBe(1);
  } finally {
    site.release();
  }
  await expect(page.getByRole("dialog", { name: "Create account" }).getByLabel("Email")).toHaveValue(invite.email, AFTER_TRANSITION);
  await waitForSunPhase(page, "formed");
  await expect(page).toHaveURL(`${APP}/sign-in`);
  await expectNoBlack(page);
});

test("the pill on the app host's /sign-in re-forms the sun there, then the site opens at /system where it ended", ({ page }) =>
  pill(page, AFTER_TRANSITION));

test("Escape mid-collapse on the site's /system re-forms the sun there, and the app host's page never opens", async ({ page }) => {
  const asked: string[] = [];
  page.on("request", (request) => {
    if (request.isNavigationRequest() && request.url().startsWith(APP)) {
      asked.push(request.url());
    }
  });
  await page.goto(`${SITE}/system`);
  await waitForArrival(page, "overview");
  const escaped = midTransition(page, "collapsing", "Escape");
  await clickSun(page);
  await escaped;
  await waitForArmedSun(page);
  await expect(page).toHaveURL(`${SITE}/system`);
  await expect(page).toHaveTitle("Solar System — Jason Kim");
  expect(asked, "page changes to the app host").toEqual([]);
});

test("Escape as the site starts to fade to black for the app host's /sign-in keeps the site's page, which takes the black away", async ({
  page,
}) => {
  const asked: string[] = [];
  page.on("request", (request) => {
    if (request.isNavigationRequest() && request.url().startsWith(APP)) {
      asked.push(request.url());
    }
  });
  await page.goto(`${SITE}/system`);
  await waitForArrival(page, "overview");
  // Pressed from the page itself, at the change that starts the fade: before it can end, at any frame rate.
  await page.evaluate(() => {
    new MutationObserver((_, observer) => {
      if (document.querySelector<HTMLElement>("[data-curtain]")?.style.opacity === "1") {
        observer.disconnect();
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
        (window as unknown as { __escaped: boolean }).__escaped = true;
      }
    }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["style"] });
  });
  await clickSun(page);
  await page.waitForFunction(() => (window as unknown as { __escaped?: boolean }).__escaped, null, AFTER_TRANSITION);
  await waitForArmedSun(page);
  await expect(page).toHaveURL(`${SITE}/system`);
  expect(await black(page), "the black").toBe("0");
  expect(asked, "page changes to the app host").toEqual([]);
});

test("Escape on the site once it has asked for the app host's /sign-in keeps the site's page, which re-forms its sun", async ({
  page,
}) => {
  const { frames, take } = await recordFrames(page);
  await page.goto(`${SITE}/system`);
  await waitForArrival(page, "overview");
  const app = await hold(page, `${APP}/sign-in`);
  const stopped = page.waitForEvent("requestfailed", { predicate: (request) => request.url().startsWith(APP), timeout: 10_000 });
  try {
    await clickSun(page);
    await expect.poll(app.asked, { message: "the site never asked for the app host", ...AFTER_TRANSITION }).toBe(true);
    await page.keyboard.press("Escape");
    await stopped;
  } finally {
    app.release();
  }
  await waitForArmedSun(page);
  await expect(page).toHaveURL(`${SITE}/system`);
  await expect(page).toHaveTitle("Solar System — Jason Kim");
  await expectNoBlack(page);
  await take();
  expect(on(frames, APP), "frames on the app host").toEqual([]);
});

test("an early fetch that never answers holds the site's page, black, for the wait's cap at most, then the app host's /sign-in opens", async ({
  page,
}) => {
  const { frames, take } = await recordFrames(page);
  await page.goto(`${SITE}/system`);
  await waitForArrival(page, "overview");
  let stalled = 0;
  await page.route(`${APP}/assets/**`, (route) => {
    if (route.request().resourceType() !== "fetch") {
      return route.continue();
    }
    stalled += 1;
    return new Promise<void>(() => {});
  });
  const opened = page.waitForRequest((request) => request.isNavigationRequest() && request.url().startsWith(`${APP}/sign-in`), AFTER_TRANSITION);
  await take();
  frames.length = 0;
  await clickSun(page);
  const navigation = await opened;
  await expect(page).toHaveURL(`${APP}/sign-in`, AFTER_TRANSITION);
  await waitForSunPhase(page, "formed");
  await take();
  expect(stalled, "early fetches that never answered").toBeGreaterThan(0);
  const wait = navigation.timing().startTime - (endOn(frames, SITE)?.at ?? Number.NaN);
  expect(wait, "from the site's end frame to the page change, ms").toBeGreaterThan(WARM_WAIT_MS - 100);
  expect(wait, "from the site's end frame to the page change, ms").toBeLessThan(WARM_WAIT_MS + 2500);
});

test("Stop once the site has asked for the app host's /sign-in keeps the site's page, whose scene goes on", async ({ page }) => {
  const { frames, take } = await recordFrames(page);
  await page.goto(`${SITE}/system`);
  await waitForArrival(page, "overview");
  const app = await hold(page, `${APP}/sign-in`);
  try {
    await clickSun(page);
    await expect.poll(app.asked, { message: "the site never asked for the app host", ...AFTER_TRANSITION }).toBe(true);
    // Stops the page change from the browser's side, not the page's.
    await (await page.context().newCDPSession(page)).send("Page.stopLoading");
    await take();
    frames.length = 0;
    await until(async () => on(await take(), SITE).length >= 10);
  } finally {
    app.release();
  }
  await expect(page).toHaveURL(`${SITE}/system`);
  expect(change(on(frames, SITE), ({ scene }) => scene?.time), "the shader clock once stopped, s").toBeGreaterThan(0.05);
  await expectNoBlack(page);
});

test("in a browser without the Navigation API, Stop once the site has asked for the app host's /sign-in still takes the black away", async ({
  page,
}) => {
  await page.addInitScript(() => Object.defineProperty(window, "navigation", { value: undefined, configurable: true }));
  await page.goto(`${SITE}/system`);
  await waitForArrival(page, "overview");
  const app = await hold(page, `${APP}/sign-in`);
  try {
    await clickSun(page);
    await expect.poll(app.asked, { message: "the site never asked for the app host", ...AFTER_TRANSITION }).toBe(true);
    await (await page.context().newCDPSession(page)).send("Page.stopLoading");
  } finally {
    app.release();
  }
  await expectNoBlack(page);
  await expect(page).toHaveURL(`${SITE}/system`);
});

test("in a browser without the Navigation API, a route change after Stop ends that ask's wait, so the next way to the app host's /sign-in stays black until it opens", async ({
  page,
}) => {
  type Hooks = { __unseenStops: () => number; __fireUnseenStops: () => void; __sendFired: (at: number) => void };
  const { frames, take } = await recordFrames(page);
  const fired: number[] = [];
  await page.exposeFunction("__sendFired", (at: number) => fired.push(at));
  await page.addInitScript((unseenStopMs) => {
    Object.defineProperty(window, "navigation", { value: undefined, configurable: true });
    // Each UNSEEN_STOP_MS timer waits for __fireUnseenStops(), which runs those still set: the test puts their mark.
    const { setTimeout: set, clearTimeout: clear } = window;
    const waiting = new Map<number, () => void>();
    let made = 0;
    Object.assign(window, {
      setTimeout: (handler: TimerHandler, ms?: number, ...args: unknown[]) => {
        if (ms !== unseenStopMs || typeof handler !== "function") {
          return set(handler, ms, ...args);
        }
        made += 1;
        const id = set(() => {}, 2 ** 31 - 1);
        waiting.set(id, () => handler());
        return id;
      },
      clearTimeout: (id?: number) => {
        waiting.delete(id ?? 0);
        clear(id);
      },
      __unseenStops: () => made,
      __fireUnseenStops: () => {
        const due = [...waiting.values()];
        waiting.clear();
        for (const run of due) {
          run();
        }
      },
    });
  }, UNSEEN_STOP_MS);
  await page.goto(`${SITE}/system`);
  await waitForArrival(page, "overview");
  const app = await hold(page, `${APP}/sign-in`);
  try {
    await clickSun(page);
    await expect.poll(app.asked, { message: "the site never asked for the app host", ...AFTER_TRANSITION }).toBe(true);
    await (await page.context().newCDPSession(page)).send("Page.stopLoading");
  } finally {
    app.release();
  }
  expect(await page.evaluate(() => (window as unknown as Hooks).__unseenStops()), "waits set once the site asked").toBe(1);
  // Before that wait's mark: the sun re-forms here.
  await page.keyboard.press("Escape");
  await waitForArmedSun(page);
  await expectNoBlack(page);
  let stalled = 0;
  await page.route(`${APP}/assets/**`, (route) => {
    if (route.request().resourceType() !== "fetch") {
      return route.continue();
    }
    stalled += 1;
    return new Promise<void>(() => {});
  });
  // That mark, inside the next way's wait for its early fetch, which never answers.
  await page.evaluate((delay) => {
    new MutationObserver((_, observer) => {
      if (document.querySelector<HTMLElement>("[data-curtain]")?.style.opacity === "1") {
        observer.disconnect();
        setTimeout(() => {
          const hooks = window as unknown as Hooks;
          hooks.__fireUnseenStops();
          hooks.__sendFired(performance.timeOrigin + performance.now());
        }, delay);
      }
    }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["style"] });
  }, WARM_WAIT_MS / 4);
  const opened = page.waitForRequest((request) => request.isNavigationRequest() && request.url().startsWith(`${APP}/sign-in`), AFTER_TRANSITION);
  await take();
  frames.length = 0;
  await clickSun(page);
  const navigation = await opened;
  await expect(page).toHaveURL(`${APP}/sign-in`, AFTER_TRANSITION);
  await take();
  expect(stalled, "early fetches that never answered").toBeGreaterThan(0);
  expect(fired, "the first ask's marks in the next way's wait").toHaveLength(1);
  expect(fired[0], "the mark, before the page change").toBeLessThan(navigation.timing().startTime);
  const held = fromEnd(frames, SITE);
  expect(held.filter(({ at }) => at > fired[0]).length, "the site's frames past the mark").toBeGreaterThan(0);
  expect(held.map(({ curtain }) => curtain), "the black over the site from its end frame on").toEqual(held.map(() => 1));
});

test("Contact from the app host's /sign-in ends its flight there on the site's form, which takes no input there", async ({
  page,
}) => {
  await page.goto(`${APP}/sign-in`);
  await waitForSunPhase(page, "formed");
  const asked = await keep(page, `${SITE}/contact`);
  await tab(page, "Contact").click();
  await expect.poll(asked, { message: "the app host never went to the site", ...AFTER_TRANSITION }).toBe(true);
  await waitForArrival(page, "sun");
  const send = page.locator('form button[type="submit"]');
  await expect(send).toHaveText("Send message");
  await expect(send).toBeVisible();
  expect(await send.evaluate((button) => button.closest("[inert]") !== null), "the form is inert").toBe(true);
  await expect(page.getByText("(opens a new tab)")).toHaveCount(0);
});

test("without WebGL on the app host's page alone, /sign-in goes on to the site's overview, which opens as a direct load", async ({
  page,
}) => {
  const { frames, take } = await recordFrames(page);
  await page.addInitScript((app) => {
    if (window.location.origin !== app) {
      return;
    }
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, contextId: string, options?: unknown) {
      return /^(experimental-)?webgl2?$/.test(contextId) ? null : getContext.call(this, contextId, options);
    } as typeof HTMLCanvasElement.prototype.getContext;
  }, APP);
  await page.goto(`${APP}/sign-in`);
  await expect(page).toHaveURL(`${SITE}/system`);
  await waitForArrival(page, "overview");
  await take();
  expect(on(frames, SITE).filter(({ pose }) => pose?.moving).length, "the site's own way in").toBeGreaterThan(0);
});

test("a page opened from the other host without WebGL shows its sections at once, with no black left over them", async ({ page }) => {
  await page.addInitScript(() => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, contextId: string, options?: unknown) {
      return /^(experimental-)?webgl2?$/.test(contextId) ? null : getContext.call(this, contextId, options);
    } as typeof HTMLCanvasElement.prototype.getContext;
  });
  await page.goto(`${SITE}/experience${writeMarker({ seed: 12345, t: 120, speed: 1, time: 0, disk: 0, azimuth: 0, compose: 0 })}`);
  await expectSectionShown(page, "saturn");
  expect(await black(page), "the black").toBe("0");
});

test("a page opened from the other host whose first frame throws takes the black away once a frame has drawn", async ({ page }) => {
  await page.addInitScript(() => {
    let writes = 0;
    let sun: unknown;
    window.addEventListener("error", (event) => event.message.includes("injected: first frame") && event.preventDefault());
    Object.defineProperty(window, "__sun", {
      configurable: true,
      get: () => sun,
      set: (next: unknown) => {
        writes += 1;
        if (writes === 1) {
          throw new Error("injected: first frame");
        }
        if (writes === 3) {
          const curtain = document.querySelector("[data-curtain]");
          Object.assign(window, { __thirdFrameBlack: curtain ? getComputedStyle(curtain).opacity : null });
        }
        sun = next;
      },
    });
  });
  await page.goto(`${SITE}/experience${writeMarker({ seed: 12345, t: 120, speed: 1, time: 0, disk: 0, azimuth: 0, compose: 0 })}`);
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __thirdFrameBlack?: string | null }).__thirdFrameBlack), {
      message: "the black at its third frame, after the second drew",
    })
    .toBe("0");
});

test("a page opened from the other host that draws no frame of its scene takes the black away after a few seconds", async ({ page }) => {
  await page.addInitScript(() => {
    window.requestAnimationFrame = () => 0;
  });
  await page.goto(`${SITE}/experience${writeMarker({ seed: 12345, t: 120, speed: 1, time: 0, disk: 0, azimuth: 0, compose: 0 })}`);
  await expectNoBlack(page);
});

test("in forced colors with a light theme, the black a page fades through stays black", async ({ page }) => {
  await page.emulateMedia({ forcedColors: "active", colorScheme: "light" });
  await page.goto(`${SITE}/experience${writeMarker({ seed: 12345, t: 120, speed: 1, time: 0, disk: 0, azimuth: 0, compose: 0 })}`);
  await expect(page.locator("[data-curtain]")).toHaveCSS("background-color", "rgb(0, 0, 0)");
});

test("a section opened from the other host starts every other body at its dim, one that fades away near the camera too", async ({
  page,
}) => {
  const { frames, take } = await recordFrames(page);
  // At this orbit clock Neptune passes close to the camera at Saturn, where it fades away.
  const t = 70;
  const azimuth = outwardAzimuth("saturn", t, false);
  await page.goto(`${SITE}/experience${writeMarker({ seed: 12345, t, speed: 0.05, time: 0, disk: 0, azimuth, compose: BODY_MAP.saturn.focusDistance })}`);
  await expectSectionShown(page, "saturn");
  await until(async () => on(await take(), SITE).length >= 20);
  expectArrivedOnSite(frames, "saturn", 1);
  const site = on(frames, SITE);
  expect(site[0].dim?.neptune, "Neptune's dim on the first frame").toBeLessThan(0.1);
  for (const id of Object.keys(site[0].dim ?? {})) {
    expect(change(site, ({ dim }) => dim?.[id]), `${id}'s change in brightness`).toBeLessThan(0.005);
  }
});

test("a fragment that isn't a marker this site writes loads like a direct load, and leaves the address bar", async ({ page }) => {
  const { frames, take } = await recordFrames(page);
  await page.goto(`${SITE}/experience#arrived=1,NaN,1,3,4,5,6`);
  await waitForArrival(page, "saturn");
  await expect(page).toHaveURL(`${SITE}/experience`);
  await take();
  expect(on(frames, SITE).filter(({ pose }) => pose?.moving).length, "the site's own way in").toBeGreaterThan(0);
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("a tap on the site's sun and a tab on the app host's /sign-in each play on the page they start on", async ({ page }) => {
    test.setTimeout(90_000);
    await bothWays(page, (target) => (target === "sun" ? tapSun(page) : tab(page, "Experience").tap()), AFTER_TRANSITION);
  });

  test("a swipe on the reels during the way out of the app host's /sign-in takes no input, so the site opens after /sign-in in history", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const { frames, take } = await recordFrames(page);
    await page.goto(`${APP}/sign-in`);
    await waitForSunPhase(page, "formed");
    const entries = await page.evaluate(() => history.length);
    const site = await hold(page, `${SITE}/**`);
    try {
      await tab(page, "Experience").tap();
      // The section shows from the moons' reveal on.
      await until(async () => on(await take(), APP).some(({ pose }) => pose?.view === "saturn" && pose.moons === 1));
      const cdp = await page.context().newCDPSession(page);
      const { width, height } = sizeOf(page);
      const touch = (type: "touchStart" | "touchMove" | "touchEnd", y = 0) =>
        cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x: width / 2, y }] });
      // Most of a page, so the reels would cross to the next section before the finger lifts.
      await touch("touchStart", height * 0.9);
      for (let y = height * 0.9; y > height * 0.1; y -= 20) {
        await touch("touchMove", y);
      }
      await touch("touchEnd");
      const drawn = on(frames, APP).length;
      await until(async () => on(await take(), APP).length >= drawn + 20);
    } finally {
      site.release();
    }
    await expect(page).toHaveURL(`${SITE}/experience`, AFTER_TRANSITION);
    expect(await page.evaluate(() => history.length), "one new entry").toBe(entries + 1);
    await page.goBack();
    await expect(page).toHaveURL(`${APP}/sign-in`);
  });
});

test.describe("full motion", () => {
  test.use({ reducedMotion: "no-preference", viewport: { width: 960, height: 600 } });

  test("a click on the site's sun and a tab on the app host's /sign-in each play on the page they start on", async ({ page }) => {
    test.setTimeout(240_000);
    await bothWays(page, (target) => (target === "sun" ? clickSun(page) : tab(page, "Experience").click()), { timeout: 90_000 });
  });

  test("the pill on the app host's /sign-in re-forms the sun there, then the site opens at /system where it ended", async ({ page }) => {
    test.setTimeout(150_000);
    await pill(page, { timeout: 90_000 });
  });
});

test.describe("Back or Forward to a page the browser kept", () => {
  const showAgain = (page: Page) =>
    page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));

  // keep()'s 204 ends the page change with an error the page hears; one the browser kept saw its page change go through.
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => navigation.addEventListener("navigateerror", (event) => event.stopImmediatePropagation()));
  });

  test("the site's page re-forms its sun", async ({ page }) => {
    await page.goto(`${SITE}/system`);
    await waitForArrival(page, "overview");
    const asked = await keep(page, `${APP}/sign-in`);
    await clickSun(page);
    await expect.poll(asked, { message: "the site never went to the app host", ...AFTER_TRANSITION }).toBe(true);
    await waitForSunPhase(page, "formed");
    await showAgain(page);
    await waitForArmedSun(page);
    await expect(page).toHaveURL(`${SITE}/system`);
    await expect(page).toHaveTitle("Solar System — Jason Kim");
    await expectNoBlack(page);
  });

  test("the app host's page goes back into the black hole", async ({ page }) => {
    await page.goto(`${APP}/sign-in`);
    await waitForSunPhase(page, "formed");
    const asked = await keep(page, `${SITE}/experience`);
    await tab(page, "Experience").click();
    await expect.poll(asked, { message: "the app host never went to the site", ...AFTER_TRANSITION }).toBe(true);
    await waitForArrival(page, "saturn");
    await showAgain(page);
    await waitForSunPhase(page, "formed");
    await expect(page).toHaveURL(`${APP}/sign-in`);
    await expect(page.getByRole("dialog", { name: "Sign in" }).getByLabel("Email")).toBeVisible();
    await expectNoBlack(page);
  });
});
