import { expect, type Page } from "@playwright/test";
import { test } from "../pageErrors";
import type { Clip, Label, Pose, Sun } from "../helpers";
import {
  around,
  clickSun,
  expectContentShown,
  expectNoPivot,
  expectWithinBand,
  litIn,
  RING_OVER_SUN,
  readSun,
  tapSun,
  waitForArrival,
  waitForArmedSun,
  waitForSunPhase,
} from "../helpers";

const DESKTOP_HOLE = { left: 162.1 / 360, r: 161.4 / 360 };

const DOLLY_STARTS = (0.7 / 1.1) ** 4;

async function expectSideFraming(page: Page): Promise<Sun> {
  const { width, height } = page.viewportSize() ?? { width: 0, height: 0 };
  const left = ({ x }: Sun) => Math.abs((width / 2 - x) / (height / 2) / DESKTOP_HOLE.left - 1);
  const size = ({ r }: Sun) => Math.abs(r / (height / 2) / DESKTOP_HOLE.r - 1);
  await expect
    .poll(
      async () => {
        const hole = await readSun(page);
        return Math.max(left(hole), size(hole));
      },
      { message: "left of center, at its size", timeout: 15_000 },
    )
    .toBeLessThan(0.01);
  const hole = await readSun(page);
  expect(left(hole), "left of center").toBeLessThan(0.01);
  expect(Math.abs(hole.y - height / 2), "mid-height").toBeLessThan(2);
  expect(size(hole), "size").toBeLessThan(0.01);
  return hole;
}

test.beforeEach(async ({ page }) => {
  await page.route("**/api/github", (route) =>
    route.fulfill({ json: { repos: [], contributions: null } }),
  );
  await page.route("**/api/age", (route) => route.fulfill({ json: { age: 26 } }));
});

function tab(page: Page, label: string) {
  return page.getByRole("navigation", { name: "Sections" }).getByText(label, { exact: true });
}

async function expectPath(page: Page, path: string) {
  await expect.poll(() => new URL(page.url()).pathname).toBe(path);
}

async function openOverview(page: Page, path = "/system?det=1") {
  await page.goto(path);
  await waitForArrival(page, "overview");
  await page.waitForTimeout(500);
}

async function expectBlackHole(page: Page) {
  await waitForSunPhase(page, "formed");
  await expectPath(page, "/void");
  await expect(page).toHaveTitle("Sign in — Jason Kim");
  await expect(page.locator('[aria-current="page"]')).toHaveCount(0);
  const sun = await readSun(page);
  expect(sun.progress).toBe(1);
  expect(sun.infall, "planets swallowed").toBe(1);
  expect(sun.armed).toBe(false);
  const ring = sun.r * RING_OVER_SUN;
  const [inside, withRing] = await litIn(
    page,
    around(page, sun.x, sun.y, ring * 0.6),
    around(page, sun.x, sun.y, ring * 1.15),
  );
  expect(inside, "inside the horizon").toBe(0);
  expect(withRing, "photon ring").toBeGreaterThan(200);
  return sun;
}

type Shot = {
  x: number;
  y: number;
  earth: { x: number; y: number };
  phase: Sun["phase"];
  progress: number;
  infall: number;
  moving: boolean;
  roll: number;
};

async function recordShots(page: Page, { fromLoad = false } = {}) {
  const install = () => {
    const shots: Shot[] = [];
    (window as unknown as { __shots: Shot[] }).__shots = shots;
    let last: Sun | undefined;
    const tick = () => {
      const sun = (window as unknown as { __sun?: Sun }).__sun;
      const pose = (window as unknown as { __pose?: Pose }).__pose;
      if (sun && pose && sun !== last) {
        last = sun;
        const { x, y, earth, phase, progress, infall } = sun;
        shots.push({ x, y, earth, phase, progress, infall, moving: pose.moving, roll: pose.roll });
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  };
  await (fromLoad ? page.addInitScript(install) : page.evaluate(install));
  return async (stillFrames = 0) => {
    await page.waitForFunction(
      (count) => {
        const shots = (window as unknown as { __shots: Shot[] }).__shots;
        return shots.length - 1 - shots.map(({ moving }) => moving).lastIndexOf(true) >= count;
      },
      stillFrames,
      { timeout: 30_000 },
    );
    return page.evaluate(() => (window as unknown as { __shots: Shot[] }).__shots.splice(0));
  };
}

const gap = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);

function landingsOf(shots: Shot[]): number[] {
  return shots.flatMap(({ moving }, i) => (i > 0 && shots[i - 1].moving && !moving ? [i] : []));
}

function expectSmoothLandings(shots: Shot[], label: string) {
  const step = (i: number) => gap(shots[i], shots[i - 1]);
  const landings = landingsOf(shots);
  expect(landings.length, `${label}: a landing was recorded`).toBeGreaterThan(0);
  for (const i of landings) {
    let flight = 0;
    for (let j = Math.max(1, i - 5); j < i; j += 1) {
      flight = Math.max(flight, step(j));
    }
    expect(step(i), `${label}: landing step vs the flight's ${flight.toFixed(1)}px`).toBeLessThan(
      Math.max(10, 2 * flight),
    );
  }
}

async function recordSunPath(page: Page, options: { fromLoad?: boolean } = {}) {
  const shots = await recordShots(page, options);
  return async (label: string, stillFrames = 0) => {
    const recorded = await shots(stillFrames);
    expectSmoothLandings(recorded, label);
    return recorded;
  };
}

function expectSlideWithoutTurning(page: Page, shots: Shot[], label: string) {
  const mid = (page.viewportSize()?.height ?? 0) / 2;
  const turn = ({ roll }: Shot) => Math.abs(Math.atan2(Math.sin(roll - shots[0].roll), Math.cos(roll - shots[0].roll)));
  expect(Math.max(...shots.map(turn)) * (180 / Math.PI), `${label}: the view turned, degrees`).toBeLessThan(1);
  expect(Math.max(...shots.map(({ y }) => Math.abs(y - mid))), `${label}: off mid-height, px`).toBeLessThan(1);
}

function expectStillAfterLanding(shots: Shot[], label: string) {
  const settled = shots.slice((landingsOf(shots).at(-1) ?? shots.length) + 1);
  expect(settled.length, `${label}: frames after landing`).toBeGreaterThanOrEqual(10);
  const end = settled[settled.length - 1];
  expect(Math.max(...settled.map((shot) => gap(shot, end))), `${label}: drift after landing, px`).toBeLessThan(0.5);
}

function expectHeldUntilTheDolly(shots: Shot[], label: string) {
  const [rest] = shots;
  const held = shots.filter(({ progress }) => progress < DOLLY_STARTS);
  const collapsing = held.filter(({ phase }) => phase === "collapsing");
  expect(collapsing.length, `${label}: frames before the dolly`).toBeGreaterThan(1);
  expect(
    Math.max(...held.map((shot) => gap(shot, rest))),
    `${label}: the sun moved before the camera, px`,
  ).toBeLessThan(1);
  expect(
    Math.max(...held.map(({ earth }) => gap(earth, rest.earth))),
    `${label}: Earth moved before the camera, px`,
  ).toBeLessThan(1);
  const easing = shots.filter(({ infall }) => infall === 0);
  expect(
    Math.max(...easing.map(({ earth }) => gap(earth, rest.earth))),
    `${label}: Earth moved before the planets fell, px`,
  ).toBeLessThan(12);
}

function expectGlideAfterLanding(shots: Shot[], label: string) {
  const landed = landingsOf(shots).at(-1) ?? 0;
  expect(landed, `${label}: a landing was recorded`).toBeGreaterThan(0);
  const end = shots[shots.length - 1];
  const move = gap(shots[landed - 1], end);
  expect(move, `${label}: the framing moved after landing, px`).toBeGreaterThan(50);
  let step = 0;
  for (let i = landed; i < shots.length; i += 1) {
    step = Math.max(step, gap(shots[i], shots[i - 1]));
  }
  expect(step, `${label}: biggest frame step of a ${move.toFixed(1)}px move`).toBeLessThan(move / 2);
}

type Still = { at: { x: number; y: number }; since: number; last: Sun; frames: number };

async function stillSun(page: Page, part: "sun" | "earth" = "sun"): Promise<Sun> {
  return test.step(`${part} still on screen`, async () => {
    await page.evaluate(() => {
      (window as unknown as { __still?: Still }).__still = undefined;
    });
    const handle = await page.waitForFunction(
      ({ part, frames, span }) => {
        const w = window as unknown as { __sun?: Sun; __still?: Still };
        const sun = w.__sun;
        const prev = w.__still;
        if (sun && sun !== prev?.last) {
          const point = part === "earth" ? sun.earth : sun;
          w.__still =
            prev && Math.hypot(point.x - prev.at.x, point.y - prev.at.y) < 0.05
              ? { ...prev, last: sun, frames: prev.frames + 1 }
              : { at: { x: point.x, y: point.y }, since: performance.now(), last: sun, frames: 0 };
        }
        const still = w.__still;
        return still && still.frames >= frames && performance.now() - still.since >= span ? still.last : null;
      },
      { part, frames: 3, span: 300 },
      { timeout: 30_000 },
    );
    return (await handle.jsonValue()) as Sun;
  });
}

async function stillEarth(page: Page) {
  await stillSun(page, "earth");
}

type Frame = [phase: Sun["phase"], progress: number, form: "none" | "inert" | "live", infall: number];

async function recordSun(page: Page, { fromLoad = false } = {}) {
  const install = () => {
    const frames: Frame[] = [];
    (window as unknown as { __sunFrames: typeof frames }).__sunFrames = frames;
    const tick = () => {
      const sun = (window as unknown as { __sun?: Sun }).__sun;
      if (sun) {
        const form = document.querySelector<HTMLElement>('[role="dialog"]');
        frames.push([sun.phase, sun.progress, form ? (form.inert ? "inert" : "live") : "none", sun.infall]);
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  };
  await (fromLoad ? page.addInitScript(install) : page.evaluate(install));
  return async () => page.evaluate(() => (window as unknown as { __sunFrames: Frame[] }).__sunFrames);
}

test("the overview sun is armed, centered, and shows a pointer on hover", async ({ page }) => {
  await openOverview(page);
  const sun = await waitForArmedSun(page);
  expect(Math.abs(sun.x - 640), "x").toBeLessThan(2);
  expect(Math.abs(sun.y - 360), "y").toBeLessThan(2);
  expect(sun.hitR).toBeGreaterThanOrEqual(22);
  expect(sun.hitR).toBeGreaterThan(sun.r);
  expect(sun.phase).toBe("idle");

  const canvas = page.locator("canvas");
  const cursor = () => canvas.evaluate((element) => getComputedStyle(element).cursor);
  await page.mouse.move(sun.x + sun.hitR - 3, sun.y);
  await expect.poll(cursor).toBe("pointer");
  await page.mouse.move(sun.x + sun.hitR + 30, sun.y);
  await expect.poll(cursor).toBe("auto");
});

test("clicking the sun collapses it into the black hole at /void", async ({ page }) => {
  await openOverview(page);
  const sun = await waitForArmedSun(page);
  const entries = await page.evaluate(() => history.length);
  await page.mouse.dblclick(sun.x, sun.y);
  const hole = await expectBlackHole(page);
  expect(await page.evaluate(() => history.length)).toBe(entries + 1);
  expect(hole.x).toBeLessThan(1280 * 0.45);
  await expect(page.getByRole("button", { name: /to system/ })).toHaveCSS("pointer-events", "auto");
  expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.tagName, hole)).toBe("CANVAS");
  await page.mouse.move(hole.x, hole.y);
  const canvas = page.locator("canvas");
  await expect.poll(() => canvas.evaluate((element) => getComputedStyle(element).cursor)).toBe("auto");

  await expect(page.getByRole("dialog", { name: "Sign in" }).getByLabel("Email")).toBeFocused();
  await page.evaluate(() =>
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true }),
    ),
  );
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(500);
  await expectPath(page, "/void");
  expect((await readSun(page)).phase).toBe("formed");
});

test("a click beside the sun does nothing", async ({ page }) => {
  await openOverview(page);
  const sun = await waitForArmedSun(page);
  await page.mouse.click(sun.x + sun.r * 2, sun.y);
  await page.waitForTimeout(800);
  await expectPath(page, "/system");
  expect((await readSun(page)).phase).toBe("idle");
});

test("the sun is inert outside the overview", async ({ page }) => {
  await openOverview(page);
  const clicked = page.evaluate(
    () =>
      new Promise<string | undefined>((resolve) => {
        const tick = () => {
          const sun = (window as unknown as { __sun?: Sun }).__sun;
          const pose = (window as unknown as { __pose?: Pose }).__pose;
          if (sun && pose?.view === "saturn" && pose.moving) {
            const target = document.elementFromPoint(sun.x, sun.y);
            const init = { bubbles: true, isPrimary: true, button: 0, pointerId: 1, clientX: sun.x, clientY: sun.y };
            target?.dispatchEvent(new PointerEvent("pointerdown", init));
            target?.dispatchEvent(new PointerEvent("pointerup", init));
            resolve(target?.tagName);
          } else {
            requestAnimationFrame(tick);
          }
        };
        requestAnimationFrame(tick);
      }),
  );
  await tab(page, "Experience").click();
  expect(await clicked, "clicked element").toBe("CANVAS");
  await expectPath(page, "/experience");
  await waitForArrival(page, "saturn");
  const sun = await readSun(page);
  expect(sun.armed).toBe(false);
  expect(sun.phase).toBe("idle");
});

test("Escape, the pill, the wordmark, and Back each re-form the sun; Forward reopens it", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await openOverview(page);
  const before = await waitForArmedSun(page);
  const sunClip = around(page, before.x, before.y, before.r * 1.3);
  const scene: Clip = { x: 0, y: 64, width: 1280, height: 656 };
  const [sunLit, sceneLit] = await litIn(page, sunClip, scene);
  expect(sunLit, "lit sun").toBeGreaterThan(500);

  const exits: [string, () => Promise<void>][] = [
    ["Escape", () => page.keyboard.press("Escape")],
    ["the pill", () => page.getByRole("button", { name: /to system/ }).click()],
    ["the wordmark", () => page.getByRole("button", { name: "gahyki" }).click()],
    [
      "Back",
      async () => {
        await page.goBack();
      },
    ],
  ];
  for (const [label, exit] of exits) {
    await clickSun(page);
    await expectBlackHole(page);
    await exit();
    await waitForSunPhase(page, "idle");
    await expect(page).toHaveURL("/system");
    await expect(page).toHaveTitle("Solar System — Jason Kim");
    await page.waitForTimeout(500);
    const after = await readSun(page);
    expect(after.armed, `${label}: armed again`).toBe(true);
    expect(after.infall, `${label}: planets home`).toBe(0);
    expect(Math.abs(after.r - before.r), `${label}: sun size`).toBeLessThan(0.5);
    const [sunNow, sceneNow] = await litIn(page, sunClip, scene);
    expectWithinBand(sunNow, sunLit, `${label}: sun`);
    expectWithinBand(sceneNow, sceneLit, `${label}: scene`);
  }

  await page.goForward();
  await expectBlackHole(page);
});

test("/void loads straight into the black hole", async ({ page }) => {
  const frames = await recordSun(page, { fromLoad: true });
  await page.goto("/void?det=1");
  await expectBlackHole(page);
  const loaded = await frames();
  expect(loaded.length, "frames from load").toBeGreaterThan(0);
  const replayed = loaded.filter(([, progress, , infall]) => progress < 1 || infall < 1);
  expect(replayed, "frames still collapsing").toEqual([]);
  await page.keyboard.press("Escape");
  await waitForSunPhase(page, "idle");
  await expect(page).toHaveURL("/system");
  await waitForArmedSun(page);
});

test("the form stays inert until the hole forms, and Escape mid-collapse re-forms the sun", async ({
  page,
}) => {
  test.setTimeout(60_000);
  await openOverview(page);
  const before = await waitForArmedSun(page);
  const sunClip = around(page, before.x, before.y, before.r * 1.3);
  const [sunLit] = await litIn(page, sunClip);
  const email = page.getByRole("dialog", { name: "Sign in" }).getByLabel("Email");

  await clickSun(page);
  await waitForSunPhase(page, "formed");
  await page.keyboard.press("Escape");
  await waitForSunPhase(page, "idle");
  const frames = await recordSun(page);
  await clickSun(page);
  await waitForSunPhase(page, "formed");
  await expect(email).toBeFocused();
  const recorded = await frames();
  const formed = recorded.findIndex(([phase]) => phase === "formed");
  const collapsing = recorded.slice(0, formed - 1);
  expect(collapsing.filter(([, , form]) => form === "live"), "live before formed").toEqual([]);
  const early = recorded.filter(
    ([, , form, infall], index) => index !== formed - 1 && form === "live" && infall < 1,
  );
  expect(early, "live before the planets are gone").toEqual([]);
  const inert = collapsing.filter(([, , form]) => form === "inert").length;
  expect(inert, "mounted while collapsing").toBeGreaterThan(0);
  await page.keyboard.press("Escape");
  await waitForSunPhase(page, "idle");

  await page.evaluate(() => {
    const tick = () => {
      const sun = (window as unknown as { __sun?: Sun }).__sun;
      if (sun?.phase === "collapsing" && sun.progress > 0) {
        (window as unknown as { __closedAt: number }).__closedAt = sun.progress;
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      } else {
        requestAnimationFrame(tick);
      }
    };
    requestAnimationFrame(tick);
  });
  await clickSun(page);
  const closedAt = await page.waitForFunction(
    () => (window as unknown as { __closedAt?: number }).__closedAt,
  );
  expect(await closedAt.jsonValue(), "closed mid-collapse").toBeLessThan(1);
  await expectPath(page, "/system");
  await waitForSunPhase(page, "idle");
  await page.waitForTimeout(500);
  const after = await readSun(page);
  expect(after.armed, "armed again").toBe(true);
  expect(after.infall, "planets home").toBe(0);
  const [sunNow] = await litIn(page, sunClip);
  expectWithinBand(sunNow, sunLit, "sun");
});

test("the Contact tab and Enter on the highlighted sun leave it whole", async ({ page }) => {
  test.setTimeout(60_000);
  await openOverview(page, "/system");
  const frames = await recordSun(page);
  await tab(page, "Contact").click();
  await expect(page).toHaveURL("/contact");
  await expectContentShown(page, "sun");

  await page.keyboard.press("Escape");
  await waitForArrival(page, "overview");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL("/contact");
  await expectContentShown(page, "sun");
  expect(new Set((await frames()).map(([phase, progress]) => `${phase}:${progress}`))).toEqual(
    new Set(["idle:0"]),
  );
});

test("a tab click while open lands on Contact with the sun lit", async ({ page }) => {
  test.setTimeout(60_000);
  const settledContact = async () => {
    await expectContentShown(page, "sun");
    await page.waitForFunction(
      () => ((window as unknown as { __label?: Label }).__label?.opacity ?? 0) > 0.84,
    );
    await page.waitForTimeout(500);
    return readSun(page);
  };
  await page.goto("/contact?det=1");
  const sun = await settledContact();
  const sunClip = around(page, sun.x, sun.y, sun.r * 0.9);
  const [sunLit] = await litIn(page, sunClip);
  expect(sunLit, "lit sun").toBeGreaterThan(2_000);

  await page.keyboard.press("Escape");
  await waitForArrival(page, "overview");
  await clickSun(page);
  await expectBlackHole(page);
  await tab(page, "Contact").click();
  await expect(page).toHaveURL("/contact");
  const after = await settledContact();
  expect(after.phase).toBe("idle");
  expect(after.progress).toBe(0);
  expect(after.infall).toBe(0);
  const [sunNow] = await litIn(page, sunClip);
  expectWithinBand(sunNow, sunLit, "sun at Contact");
});

test("from the overview the hole slides left without turning the view, and slides back on close", async ({
  page,
}) => {
  test.setTimeout(60_000);
  await openOverview(page);
  const landed = await recordSunPath(page);
  await clickSun(page);
  await expectBlackHole(page);
  const open = await landed("open", 12);
  expectSlideWithoutTurning(page, open, "open");
  expectStillAfterLanding(open, "open");
  await expectSideFraming(page);
  await page.keyboard.press("Escape");
  await waitForSunPhase(page, "idle");
  expectSlideWithoutTurning(page, await landed("close"), "close");
});

test("Back from Home lands on the side framing and holds still", async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto("/void?det=1");
  await expectBlackHole(page);
  await tab(page, "Home").click();
  await expectContentShown(page, "earth");
  const landed = await recordSunPath(page);
  await page.goBack();
  await expectBlackHole(page);
  expectStillAfterLanding(await landed("back from Home", 12), "back from Home");
  await expectSideFraming(page);
});

async function turnMidFlight(page: Page, viewport: { width: number; height: number }) {
  await page.setViewportSize(viewport);
  const moving = await page.evaluate(() => (window as unknown as { __pose?: Pose }).__pose?.moving);
  expect(moving, "turned mid-flight").toBe(true);
}

async function turnMidCollapse(page: Page, viewport: { width: number; height: number }) {
  await page.waitForFunction(() => ((window as unknown as { __sun?: Sun }).__sun?.progress ?? 0) > 0.2);
  await turnMidFlight(page, viewport);
}

test.describe("in full motion", () => {
  test.use({ reducedMotion: "no-preference", viewport: { width: 960, height: 600 } });

  const PLAIN_SATURN_SUN = { x: 440.23, y: 193.55 };

  for (const early of [false, true]) {
    const when = early ? "before the dolly starts" : "while open";
    test(`a tab click ${when} lands on Saturn's real orbit, without drifting`, async ({ page }) => {
      test.setTimeout(240_000);
      await page.goto("/system?det=1");
      await waitForArrival(page, "overview", 90_000);
      if (early) {
        const clicked = page.evaluate(
          () =>
            new Promise<number>((resolve) => {
              const tick = () => {
                const sun = (window as unknown as { __sun?: Sun }).__sun;
                if (sun?.phase === "collapsing" && sun.progress > 0) {
                  const tabs = document.querySelectorAll<HTMLButtonElement>('nav[aria-label="Sections"] button');
                  [...tabs].find((button) => button.textContent === "Experience")?.click();
                  resolve(sun.progress);
                } else {
                  requestAnimationFrame(tick);
                }
              };
              requestAnimationFrame(tick);
            }),
        );
        await clickSun(page);
        expect(await clicked, "collapse progress at the click").toBeLessThan(DOLLY_STARTS);
      } else {
        await clickSun(page);
        await waitForSunPhase(page, "formed", 90_000);
        await tab(page, "Experience").click();
      }
      await expectPath(page, "/experience");
      const landing = await page.waitForFunction(
        () => {
          const pose = (window as unknown as { __pose?: Pose }).__pose;
          const sun = (window as unknown as { __sun?: Sun }).__sun;
          return pose?.view === "saturn" && !pose.moving && sun
            ? { azimuth: pose.azimuth, infall: sun.infall }
            : null;
        },
        undefined,
        { timeout: 90_000 },
      );
      const { azimuth, infall } = (await landing.jsonValue()) as { azimuth: number; infall: number };
      expect.soft(infall, "planets home at landing").toBe(0);
      await expectNoPivot(page, azimuth, "black hole → Experience");
      const fromHole = await stillSun(page);
      expect(
        Math.hypot(fromHole.x - PLAIN_SATURN_SUN.x, fromHole.y - PLAIN_SATURN_SUN.y),
        "framed like a plain flight, px",
      ).toBeLessThan(1);
    });
  }

  test("from the overview the hole slides left without turning the view", async ({ page }) => {
    test.setTimeout(240_000);
    await page.goto("/system?det=1");
    await waitForArrival(page, "overview", 90_000);
    const landed = await recordSunPath(page);
    await clickSun(page);
    await waitForSunPhase(page, "formed", 90_000);
    expectSlideWithoutTurning(page, await landed("open"), "open");
    await expectSideFraming(page);
  });

  test("Back from Home or GitHub holds the frame until the camera pulls out", async ({ page }) => {
    test.setTimeout(300_000);
    await page.goto("/void?det=1");
    await waitForSunPhase(page, "formed", 90_000);
    for (const [label, id] of [
      ["Home", "earth"],
      ["GitHub", "mars"],
    ] as const) {
      await tab(page, label).click();
      await waitForArrival(page, id, 90_000);
      await stillSun(page);
      const landed = await recordSunPath(page);
      await page.goBack();
      await waitForSunPhase(page, "formed", 90_000);
      const back = await landed(`back from ${label}`, 12);
      expectHeldUntilTheDolly(back, `back from ${label}`);
      expectStillAfterLanding(back, `back from ${label}`);
      await expectSideFraming(page);
    }
  });

  test("with the orbit clock running, Back from Home holds Earth still until the camera pulls out", async ({
    page,
  }) => {
    test.setTimeout(240_000);
    await page.goto("/void");
    await waitForSunPhase(page, "formed", 90_000);
    await tab(page, "Home").click();
    await waitForArrival(page, "earth", 90_000);
    await stillEarth(page);
    const shots = await recordShots(page);
    await page.goBack();
    await waitForSunPhase(page, "formed", 90_000);
    const back = await shots();
    const [rest] = back;
    const held = back.filter(({ progress }) => progress < DOLLY_STARTS);
    expect(held.filter(({ phase }) => phase === "collapsing").length, "frames before the dolly").toBeGreaterThan(1);
    expect(
      Math.max(...held.map(({ earth }) => gap(earth, rest.earth))),
      "Earth moved before the camera, px",
    ).toBeLessThan(1);
  });

  test("widening the window mid-flight glides Saturn to its new framing after landing", async ({ page }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width: 700, height: 600 });
    await page.goto("/system?det=1");
    await waitForArrival(page, "overview", 90_000);
    const shots = await recordShots(page);
    await tab(page, "Experience").click();
    await page.waitForFunction(() => {
      const pose = (window as unknown as { __pose?: Pose }).__pose;
      return pose?.view === "saturn" && pose.moving;
    });
    await turnMidFlight(page, { width: 960, height: 600 });
    await waitForArrival(page, "saturn", 90_000);
    await stillSun(page);
    expectGlideAfterLanding(await shots(), "700px to 960px wide");
  });
});

test("closing right after Back from a section leaves its moons dark", async ({ page }) => {
  test.setTimeout(60_000);
  const moons = () =>
    page.evaluate(() => (window as unknown as { __pose?: Pose }).__pose?.moons ?? null);
  await openOverview(page);
  await clickSun(page);
  await waitForSunPhase(page, "formed");
  await tab(page, "Experience").click();
  await expectContentShown(page, "saturn");
  await expect.poll(moons).toBe(1);

  const atClose = await page.evaluate(
    () =>
      new Promise<number>((resolve, reject) => {
        const deadline = performance.now() + 10_000;
        const tick = () => {
          const pose = (window as unknown as { __pose?: Pose }).__pose;
          const sun = (window as unknown as { __sun?: Sun }).__sun;
          if (pose && sun?.phase === "collapsing" && pose.moons < 0.95) {
            window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
            resolve(pose.moons);
          } else if (performance.now() > deadline) {
            reject(new Error("the moons never started fading"));
          } else {
            requestAnimationFrame(tick);
          }
        };
        history.back();
        requestAnimationFrame(tick);
      }),
  );
  expect(atClose, "closed mid-fade").toBeGreaterThan(0);
  await waitForSunPhase(page, "idle");
  await expectPath(page, "/system");
  expect(await moons()).toBe(0);
});

test.describe("phone on its side", () => {
  test.use({ viewport: { width: 844, height: 390 }, isMobile: true, hasTouch: true });

  test("the black hole sits left, mid-height, and turns to and from a section without a jump", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await openOverview(page);
    const landed = await recordSunPath(page);
    await tapSun(page);
    await expectBlackHole(page);
    expectSlideWithoutTurning(page, await landed("open"), "open");
    const hole = await expectSideFraming(page);

    await page.getByRole("navigation", { name: "Sections" }).getByText("Experience", { exact: true }).tap();
    await expectContentShown(page, "saturn");
    await landed("to a section");

    await page.goBack();
    await expectBlackHole(page);
    await landed("back from a section");
    const again = await expectSideFraming(page);
    expect(Math.hypot(again.x - hole.x, again.y - hole.y), "same framing").toBeLessThan(2);

    await page.getByRole("button", { name: "Back to the solar system" }).tap();
    await waitForSunPhase(page, "idle");
    await landed("close");
  });

  test.describe("in full motion", () => {
    test.use({ reducedMotion: "no-preference" });

    test("from the overview the hole slides left without rising or turning the view", async ({ page }) => {
      test.setTimeout(240_000);
      await page.goto("/system?det=1");
      await waitForArrival(page, "overview", 90_000);
      await page.waitForTimeout(500);
      const landed = await recordSunPath(page);
      await tapSun(page);
      await waitForSunPhase(page, "formed", 90_000);
      expectSlideWithoutTurning(page, await landed("open"), "open");
    });

    test("turning the phone upright mid-collapse glides the hole above the form after landing", async ({ page }) => {
      test.setTimeout(240_000);
      await page.goto("/system?det=1");
      await waitForArrival(page, "overview", 90_000);
      const shots = await recordShots(page);
      await tapSun(page);
      await turnMidCollapse(page, { width: 390, height: 844 });
      await waitForSunPhase(page, "formed", 90_000);
      const hole = await stillSun(page);
      expectGlideAfterLanding(await shots(), "sideways to upright");
      expect(Math.abs(hole.x - 195), "centered").toBeLessThan(2);
      expect(hole.y, "high on the screen").toBeLessThan(844 * 0.4);
    });
  });

  test("/void loads straight into the side framing", async ({ page }) => {
    const landed = await recordSunPath(page, { fromLoad: true });
    await page.goto("/void?det=1");
    await expectBlackHole(page);
    await landed("load");
    await expectSideFraming(page);
  });

  test("turning the phone on /void moves the hole beside the form", async ({ page }) => {
    test.setTimeout(60_000);
    await page.setViewportSize({ width: 390, height: 844 });
    await openOverview(page);
    await tapSun(page);
    expect((await expectBlackHole(page)).y, "upright: high on the screen").toBeLessThan(844 * 0.4);

    await page.setViewportSize({ width: 844, height: 390 });
    const hole = await expectSideFraming(page);
    const email = await page.getByRole("dialog").getByLabel("Email").boundingBox();
    expect(email?.x ?? 0, "form right of the disk").toBeGreaterThan(hole.x + hole.r * (3.2 / 2.3));
  });
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("a tap collapses the sun, with a 44px+ target, and the back button re-forms it", async ({
    page,
  }) => {
    await openOverview(page);
    const sun = await waitForArmedSun(page);
    expect(sun.hitR).toBeGreaterThanOrEqual(22);
    expect(sun.r).toBeLessThan(20);
    await tapSun(page, 20);
    const hole = await expectBlackHole(page);
    expect(hole.y).toBeLessThan(844 * 0.4);

    await page.getByRole("button", { name: "Back to the solar system" }).tap();
    await waitForSunPhase(page, "idle");
    await expect(page).toHaveURL("/system");
    await waitForArmedSun(page);
  });

  test.describe("in full motion", () => {
    test.use({ reducedMotion: "no-preference" });

    test("turning the phone sideways mid-collapse glides the hole beside the form after landing", async ({
      page,
    }) => {
      test.setTimeout(240_000);
      await page.goto("/system?det=1");
      await waitForArrival(page, "overview", 90_000);
      const shots = await recordShots(page);
      await tapSun(page);
      await turnMidCollapse(page, { width: 844, height: 390 });
      await waitForSunPhase(page, "formed", 90_000);
      await stillSun(page);
      expectGlideAfterLanding(await shots(), "upright to sideways");
      await expectSideFraming(page);
    });

    test("Back from Home holds Earth still until the camera pulls out", async ({ page }) => {
      test.setTimeout(240_000);
      await page.goto("/void?det=1");
      await waitForSunPhase(page, "formed", 90_000);
      await tab(page, "Home").tap();
      await waitForArrival(page, "earth", 90_000);
      await stillSun(page);
      const landed = await recordSunPath(page);
      await page.goBack();
      await waitForSunPhase(page, "formed", 90_000);
      const back = await landed("back from Home", 12);
      expectHeldUntilTheDolly(back, "back from Home");
      expectStillAfterLanding(back, "back from Home");
      expect((await readSun(page)).y, "high on the screen").toBeLessThan(844 * 0.4);
    });
  });
});
