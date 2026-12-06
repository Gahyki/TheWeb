import { expect, type Page } from "@playwright/test";
import { test } from "../fixtures";
import type { Sun, SunFrame } from "../helpers";
import {
  expectContentShown,
  expectFormWaitsForPlanets,
  expectNoPivot,
  expectSunRestored,
  lightOf,
  measureArmedSun,
  RING_OVER_SUN,
  readSun,
  recordSunFrames,
  tapSun,
  waitForArmedSun,
  waitForArrival,
  waitForSunPhase,
  waitForBlackHoleShaders,
} from "../helpers";

/**
 * The default desktop experience: full motion with bloom. 960px is still
 * desktop (bloom mounts above 768px) but cheaper to render in software GL.
 */
test.use({ reducedMotion: "no-preference", viewport: { width: 960, height: 600 } });

/** CI's software GL runs full-motion flights many times slower than real time. */
const FLIGHT_TIMEOUT = 90_000;

/** Min mean-luma gain from bloom. Measured: 3.8× with bloom, 0.97× without. */
const BLOOM_GAIN = 1.5;

test("the overview sweep lands still with content, and Escape pulls back", async ({ page }) => {
  test.setTimeout(240_000);
  await page.goto("/system");
  await waitForArrival(page, "overview", FLIGHT_TIMEOUT);

  const nav = page.getByRole("navigation", { name: "Sections" });
  await nav.getByText("Experience", { exact: true }).click();
  await expect(page).toHaveURL("/experience");
  const landed = await waitForArrival(page, "saturn", FLIGHT_TIMEOUT);
  await expectNoPivot(page, landed, "System → Experience");
  await expectContentShown(page, "saturn");

  await page.keyboard.press("Escape");
  await expect(page).toHaveURL("/system");
  await waitForArrival(page, "overview", FLIGHT_TIMEOUT);
  await expect(page.locator("[data-scroll-root]")).toHaveCount(0);
});

async function settledOverviewLight(page: Page) {
  await waitForArrival(page, "overview", FLIGHT_TIMEOUT);
  return lightOf(page, await page.screenshot());
}

test("bloom brightens the overview", async ({ page }) => {
  test.setTimeout(150_000);
  await page.goto("/system?det=1");
  const bloom = await settledOverviewLight(page);
  // The same ?det=1 frame under reduced motion, which drops bloom (and
  // star twinkle, which dims the full-motion frame).
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.reload();
  const plain = await settledOverviewLight(page);
  expect(
    bloom.mean / plain.mean,
    `mean luma ${bloom.mean.toFixed(2)} with bloom vs ${plain.mean.toFixed(2)} without`,
  ).toBeGreaterThan(BLOOM_GAIN);
});

/** Earth's distance from the sun, in photon-ring radii. */
const ringsOut = (f: SunFrame) => Math.hypot(f.earth.x - f.x, f.earth.y - f.y) / (f.r * RING_OVER_SUN);

/** Polls until Earth is back within half a pixel of where it was in `before`. */
async function expectEarthHome(page: Page, before: Sun, label: string) {
  await expect
    .poll(
      async () => {
        const { earth } = await readSun(page);
        return Math.hypot(earth.x - before.earth.x, earth.y - before.earth.y);
      },
      { message: `${label}: Earth home, px` },
    )
    .toBeLessThan(0.5);
}

test.describe("phone on its side", () => {
  test.use({ viewport: { width: 844, height: 390 }, isMobile: true, hasTouch: true });

  test("the planets spiral into the black hole before the sign-in shows, and Escape returns them", async ({
    page,
  }) => {
    test.setTimeout(240_000);
    await page.goto("/system?det=1");
    await waitForArrival(page, "overview", FLIGHT_TIMEOUT);
    await waitForBlackHoleShaders(page);
    const before = await measureArmedSun(page);

    const frames = await recordSunFrames(page);
    await tapSun(page);
    await waitForSunPhase(page, "formed", FLIGHT_TIMEOUT);
    await expect(page.getByRole("dialog", { name: "Sign in" }).getByLabel("Email")).toBeFocused();
    const opening = await frames();
    expectFormWaitsForPlanets(opening, "opening");
    const formed = opening.findIndex((f) => f.phase === "formed");
    const fall = opening.slice(0, formed + 1).map(ringsOut);
    expect(fall[0], "Earth on its orbit").toBeGreaterThan(7);
    expect(fall[formed], "Earth inside the ring").toBeLessThan(1);
    for (let i = 1; i < fall.length; i += 1) {
      expect(fall[i], `Earth never backs out, frame ${i}`).toBeLessThan(fall[i - 1] * 1.03);
    }
    expect(fall.filter((earth) => earth > 1.5 && earth < 6).length, "frames mid-fall").toBeGreaterThanOrEqual(2);
    expect(opening[formed].infall, "infall when formed").toBe(1);

    await page.keyboard.press("Escape");
    await expectSunRestored(page, before, "sun", FLIGHT_TIMEOUT);
    await expect(page).toHaveURL("/system");
    await expectEarthHome(page, before.sun, "after Escape");
    const falling = [...opening, ...(await frames())].filter((f) => f.infall > 0 && f.infall < 1);
    expect(
      falling.filter((f) => f.active !== true),
      "FrameCap at its active rate mid-infall",
    ).toEqual([]);
  });

  test("Escape mid-fall, then Back mid-restore: the planets turn straight around, and the sign-in waits for them", async ({
    page,
  }) => {
    test.setTimeout(240_000);
    await page.goto("/system?det=1");
    await waitForArrival(page, "overview", FLIGHT_TIMEOUT);
    await waitForBlackHoleShaders(page);
    const before = await waitForArmedSun(page);

    const frames = await recordSunFrames(page);
    await page.evaluate(() => {
      let escapedAt = 0;
      const tick = () => {
        const sun = (window as unknown as { __sun?: Sun }).__sun;
        if (!escapedAt && sun?.phase === "collapsing" && sun.infall > 0.4 && sun.infall < 0.8) {
          escapedAt = sun.infall;
          window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
        } else if (escapedAt && sun?.phase === "restoring" && sun.infall < escapedAt * 0.6) {
          (window as unknown as { __interrupts: number[] }).__interrupts = [escapedAt, sun.infall];
          history.back();
          return;
        }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    await tapSun(page);
    const interrupts = await page.waitForFunction(
      () => (window as unknown as { __interrupts?: number[] }).__interrupts,
      undefined,
      { timeout: FLIGHT_TIMEOUT },
    );
    const [, backAt] = (await interrupts.jsonValue()) as number[];
    expect(backAt, "Back mid-restore").toBeGreaterThan(0);
    await waitForSunPhase(page, "formed", FLIGHT_TIMEOUT);
    await expect(page.getByRole("dialog", { name: "Sign in" }).getByLabel("Email")).toBeFocused();

    const recorded = await frames();
    const reopen = recorded.slice(recorded.map((f) => f.phase).lastIndexOf("restoring") + 1);
    const turn = reopen.reduce((lowest, f, i) => (f.infall < reopen[lowest].infall ? i : lowest), 0);
    const swallowed = reopen.findIndex((f) => f.infall === 1);
    expect(turn, "frames still restoring after Back").toBeLessThanOrEqual(1);
    expect(swallowed, "swallowed after turning around").toBeGreaterThan(turn);
    const rising = reopen.slice(turn, swallowed + 1);
    const held = rising.filter((f, i) => i > 0 && f.infall <= rising[i - 1].infall);
    expect(held.length, "frames the infall held after Back").toBe(0);
    expectFormWaitsForPlanets(recorded, "reopen");

    await page.keyboard.press("Escape");
    await waitForSunPhase(page, "idle", FLIGHT_TIMEOUT);
    await expect(page).toHaveURL("/system");
    await expectEarthHome(page, before, "after Escape, Back, Escape");
  });
});
