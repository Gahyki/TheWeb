/** Shared shapes, math, and waits for the camera-pose test hooks. */

import { expect, type Locator, type Page } from "@playwright/test";
import jsQR from "jsqr";
import type { SceneState } from "../src/handOffMarker";
import { forLocalPair, holdsOn } from "../src/hosts";
import vercel from "../vercel.json" with { type: "json" };

/** A CSP violation: the directive it broke and what it blocked. */
export type Violation = { directive: string; blocked: string };

/** Every CSP violation on each page of this tab from now on. */
export async function watchCsp(page: Page) {
  const violations: Violation[] = [];
  await page.exposeFunction("__reportCsp", (violation: Violation) => violations.push(violation));
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) =>
      (window as unknown as { __reportCsp: (violation: Violation) => void }).__reportCsp({
        directive: event.effectiveDirective,
        blocked: event.blockedURI,
      }),
    );
  });
  return violations;
}

/** vercel.json's CSP for the web service's pages on `origin`'s host, with a local pair's origins in place of production's. */
export function deployedCsp(origin: string) {
  const url = new URL(origin);
  const policy = vercel.services.web.headers
    .filter((rule) => holdsOn(rule, url.hostname))
    .flatMap((rule) => rule.headers)
    .find(({ key }) => key === "Content-Security-Policy")?.value;
  return policy === undefined ? undefined : forLocalPair(policy, url);
}

/** Mirror of the `window.__pose` test hook written by CameraDirector. */
export type Pose = {
  azimuth: number;
  radius: number;
  elevation: number;
  view: string;
  moving: boolean;
  moons: number;
  roll: number;
};

/** Mirror of the `window.__label` test hook written by PlanetCaption. */
export type Label = {
  opacity: number;
  settled: boolean;
  /** Focused planet's display name, or null when nothing is focused. */
  name: string | null;
  /** Planet-center minus label-midpoint, in CSS pixels; null unfocused. */
  screenDeltaX: number | null;
};

/** Mirror of the `window.__perf` probe written by PerfProbe. */
export type Perf = {
  /** Previous frame's draw calls (renderer info auto-resets per render). */
  calls: number;
  geometries: number;
  textures: number;
  programs: number;
  /** Frame interval FrameCap chose for the current tick, in ms. */
  interval: number;
  /** Measured display vsync period (median), in ms. */
  period: number;
  active: boolean;
};

/** Mirror of the `window.__hole` test hook written by Singularity: which of its groups draw, and whether their programs are prebuilt. */
export type Hole = { ring: boolean; disk: boolean; warm: boolean };

/** Mirror of the `window.__sun` test hook written by SunGate. */
export type Sun = {
  x: number;
  y: number;
  r: number;
  hitR: number;
  armed: boolean;
  phase: "idle" | "collapsing" | "formed" | "restoring";
  progress: number;
  infall: number;
  earth: { x: number; y: number };
  /** GSAP's clock at this frame, in seconds: the one tweens and delayed calls run on. */
  clock: number;
};

export async function readSun(page: Page): Promise<Sun> {
  const sun = await page.evaluate(() => (window as unknown as { __sun?: Sun }).__sun ?? null);
  expect(sun, "window.__sun").not.toBeNull();
  return sun as Sun;
}

/** Waits for the sun to reach `phase` with the camera at rest. */
export async function waitForSunPhase(page: Page, phase: Sun["phase"], timeout = 30_000) {
  await page.waitForFunction(
    (target) => {
      const sun = (window as unknown as { __sun?: Sun }).__sun;
      const pose = (window as unknown as { __pose?: Pose }).__pose;
      return sun?.phase === target && pose?.moving === false;
    },
    phase,
    { timeout },
  );
}

/** Waits until the black hole's shader programs are prebuilt, so a first collapse doesn't build them mid-flight. */
export async function waitForBlackHoleShaders(page: Page): Promise<void> {
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __hole?: Hole }).__hole?.warm ?? null), {
      message: "the black hole's shaders never prebuilt",
      timeout: 10_000,
    })
    .toBe(true);
}

/** Asserts the black hole is centered and above the stacked form: its center in the top 40% of the viewport. */
export async function expectHoleAboveForm(page: Page): Promise<void> {
  const { width, height } = page.viewportSize() ?? { width: 0, height: 0 };
  await expect
    .poll(async () => Math.abs((await readSun(page)).x - width / 2), { message: "centered", timeout: 15_000 })
    .toBeLessThan(2);
  const hole = await readSun(page);
  expect(hole.y, "above the form").toBeLessThan(height * 0.4);
}

/** The bottom edge of `locator`, or Infinity when it has no box. */
export async function bottomOf(locator: Locator) {
  const box = await locator.boundingBox();
  return (box?.y ?? Number.POSITIVE_INFINITY) + (box?.height ?? 0);
}

/**
 * Full width and across the bottom, under the centered black hole. A classic
 * scrollbar (headed runs) belongs to the scroller, not the form.
 */
export async function expectStacked(page: Page, dialog: Locator) {
  const { width, height } = page.viewportSize() ?? { width: 0, height: 0 };
  await expect
    .poll(
      () =>
        dialog.evaluate((node) => {
          const box = node.getBoundingClientRect();
          const scroller = node.parentElement;
          return [box.x, box.width + (scroller ? scroller.offsetWidth - scroller.clientWidth : 0)];
        }),
      "full width",
    )
    .toEqual([0, width]);
  expect(await bottomOf(dialog), "at the bottom").toBeGreaterThanOrEqual(height - 1);
  await expectHoleAboveForm(page);
}

/** Waits until a click on the sun would open the black hole. */
export async function waitForArmedSun(page: Page): Promise<Sun> {
  await expect
    .poll(async () => (await readSun(page)).armed, {
      message: "sun never armed",
      timeout: 30_000,
    })
    .toBe(true);
  return readSun(page);
}

/** Clicks `dx` CSS pixels right of the armed sun's center. */
export async function clickSun(page: Page, dx = 0) {
  const sun = await waitForArmedSun(page);
  await page.mouse.click(sun.x + dx, sun.y);
}

/** Taps `dx` CSS pixels right of the armed sun's center. */
export async function tapSun(page: Page, dx = 0) {
  const sun = await waitForArmedSun(page);
  await page.touchscreen.tap(sun.x + dx, sun.y);
}

/** Shortest signed angular distance from one azimuth to another. */
export function wrappedDelta(from: number, to: number): number {
  const delta = (to - from) % (Math.PI * 2);
  if (delta > Math.PI) {
    return delta - Math.PI * 2;
  }
  if (delta < -Math.PI) {
    return delta + Math.PI * 2;
  }
  return delta;
}

/**
 * Waits until the camera has landed on `view` (a body or "overview") and
 * resolves with the landing azimuth.
 */
export async function waitForArrival(page: Page, view: string, timeout = 30_000) {
  const handle = await page.waitForFunction(
    (target) => {
      const pose = (window as unknown as { __pose?: Pose }).__pose;
      return pose && pose.view === target && !pose.moving ? { azimuth: pose.azimuth } : null;
    },
    view,
    { timeout },
  );
  const { azimuth } = (await handle.jsonValue()) as { azimuth: number };
  return azimuth;
}

/** Max tolerated azimuth drift after landing (radians, ≈0.6°). */
const MAX_DRIFT = 0.01;

export async function readAzimuth(page: Page): Promise<number> {
  const azimuth = await page.evaluate(
    () => (window as unknown as { __pose?: Pose }).__pose?.azimuth ?? null,
  );
  expect(azimuth).not.toBeNull();
  return azimuth as number;
}

/** Asserts the camera stays put through the post-arrival settle window. */
export async function expectNoPivot(page: Page, landed: number, label: string) {
  // Two samples bracket the first ~1.2s after landing — the window where
  // every historical pivot variant showed (glide time constant ~250ms).
  await page.waitForTimeout(400);
  const early = await readAzimuth(page);
  await page.waitForTimeout(800);
  const late = await readAzimuth(page);
  expect
    .soft(Math.abs(wrappedDelta(landed, early)), `early pivot after ${label}`)
    .toBeLessThan(MAX_DRIFT);
  expect(Math.abs(wrappedDelta(landed, late)), `late pivot after ${label}`).toBeLessThan(MAX_DRIFT);
}

/** The opacity `locator` is drawn at: its own times every ancestor's. */
async function opacityOf(locator: Locator) {
  return locator.evaluate((element) => {
    let opacity = 1;
    for (let node: Element | null = element; node; node = node.parentElement) {
      opacity *= Number(getComputedStyle(node).opacity);
    }
    return opacity;
  });
}

/** Waits until each part is drawn at full opacity: Playwright's visibility checks ignore opacity. */
export async function expectSeen(...parts: Locator[]) {
  for (const part of parts) {
    await expect.poll(() => opacityOf(part), `${part} faded in`).toBeGreaterThan(0.99);
  }
}

/** The tab labelled `label` in the "Sections" nav. */
export function tab(page: Page, label: string) {
  return page.getByRole("navigation", { name: "Sections" }).getByText(label, { exact: true });
}

/** Top edge of the phone tab bar (the "Sections" nav). */
export async function tabBarTop(page: Page) {
  const box = await page.getByRole("navigation", { name: "Sections" }).boundingBox();
  if (!box) {
    throw new Error("No tab bar is rendered.");
  }
  return box.y;
}

/**
 * Asserts touch-sized form controls in `container`: 16px+ field text (iOS
 * Safari zooms into smaller fields on focus), 44px+ tall fields, and buttons
 * 44px+ each way.
 */
export async function expectTouchSized(container: Locator) {
  const fields = await container.locator("input, textarea").all();
  expect(fields.length, "fields").toBeGreaterThan(0);
  for (const field of fields) {
    const fontSize = await field.evaluate((element) => Number.parseFloat(getComputedStyle(element).fontSize));
    expect(fontSize, "16px+ field text").toBeGreaterThanOrEqual(16);
    expect((await field.boundingBox())?.height ?? 0, "a 44px+ field").toBeGreaterThanOrEqual(44);
  }
  for (const button of await container.getByRole("button").all()) {
    const box = await button.boundingBox();
    expect(box?.height ?? 0, "a 44px+ tall button").toBeGreaterThanOrEqual(44);
    expect(box?.width ?? 0, "a 44px+ wide button").toBeGreaterThanOrEqual(44);
  }
}

/**
 * Asserts the fields in `container` type with normal letter-spacing, not the
 * tracking they would otherwise inherit from their labels, and that those
 * labels and the submit button keep their tracking. Compares numbers, since
 * a zero letter-spacing can compute to "normal" or to a 0px length.
 */
export async function expectNormalLetterSpacing(container: Locator) {
  const spacingOf = (locator: Locator) =>
    locator.evaluate((element) => Number.parseFloat(getComputedStyle(element).letterSpacing) || 0);
  const fields = await container.locator("input, textarea").all();
  expect(fields.length, "fields").toBeGreaterThan(0);
  for (const field of fields) {
    expect(await spacingOf(field), "a field's letter-spacing").toBe(0);
    const labelTracking = await field.evaluate((element) => {
      const label = (element as HTMLInputElement).labels?.[0];
      return label ? Number.parseFloat(getComputedStyle(label).letterSpacing) || 0 : null;
    });
    expect(labelTracking, "its label's tracking").toBeGreaterThan(0);
  }
  expect(await spacingOf(container.locator('button[type="submit"]')), "the submit button's tracking").toBeGreaterThan(0);
}

const FILL_HINTS = [
  "name",
  "type",
  "autocomplete",
  "inputmode",
  "pattern",
  "data-1p-ignore",
  "data-lpignore",
  "data-bwignore",
  "data-form-type",
];

/** The attributes password managers read, on each form and input in `container`. */
export async function fillHints(container: Locator) {
  return container.locator("form, input").evaluateAll(
    (elements, names) =>
      elements.map((element) =>
        Object.fromEntries(
          names.filter((name) => element.hasAttribute(name)).map((name) => [name, element.getAttribute(name)]),
        ),
      ),
    FILL_HINTS,
  );
}

/** fillHints of the sign-in's password step. */
export const PASSWORD_STEP_HINTS = [
  {},
  { name: "email", type: "text", autocomplete: "username", inputmode: "email" },
  { name: "password", type: "password", autocomplete: "current-password" },
];

/** The page's system color `keyword` as computed, e.g. GrayText, what a disabled control shows under forced colors. */
export async function systemColor(page: Page, keyword: "GrayText" | "ButtonFace" | "ButtonText" | "Canvas") {
  return page.evaluate((keyword) => {
    const probe = document.body.appendChild(document.createElement("span"));
    probe.style.color = keyword;
    const { color } = getComputedStyle(probe);
    probe.remove();
    return color;
  }, keyword);
}

/** A text field's selection, start and end. */
export async function selection(field: Locator) {
  return field.evaluate((input: HTMLInputElement) => [input.selectionStart, input.selectionEnd]);
}

/** Asserts the password field labelled `label` shows its text as typed, or hides it, and that its show button is pressed to match. */
export async function expectPasswordShown(container: Locator, label: string, shown: boolean) {
  await expect(container.getByLabel(label, { exact: true })).toHaveAttribute("type", shown ? "text" : "password");
  await expect(container.getByRole("button", { name: `Show ${label.toLowerCase()}`, exact: true })).toHaveAttribute(
    "aria-pressed",
    String(shown),
  );
}

/** The controls whose focus outline runs off the screen; each is focused in turn to measure it. */
export async function outlinesOffScreen(controls: Locator) {
  return controls.evaluateAll((elements) =>
    elements
      .filter((element) => {
        (element as HTMLElement).focus();
        const { outlineOffset, outlineWidth } = getComputedStyle(element);
        const reach = Number.parseFloat(outlineOffset) + Number.parseFloat(outlineWidth);
        const box = element.getBoundingClientRect();
        return (
          box.left - reach < 0 ||
          box.top - reach < 0 ||
          box.right + reach > window.innerWidth ||
          box.bottom + reach > window.innerHeight
        );
      })
      .map((element) => element.textContent),
  );
}

/** Focuses `control` and asserts it draws a solid focus outline. */
export async function expectOutlineOnFocus(control: Locator) {
  await control.focus();
  await expect(control).toHaveCSS("outline-style", "solid");
}

/**
 * Waits for the flight to `id` to land, then asserts its section is really
 * shown (see expectSectionShown).
 */
export async function expectContentShown(page: Page, id: string) {
  await waitForArrival(page, id);
  await expectSectionShown(page, id);
}

/**
 * Asserts the section `id` is really shown, without waiting for a landing:
 * Playwright's visibility and viewport checks ignore opacity and
 * pointer-events.
 */
export async function expectSectionShown(page: Page, id: string) {
  const root = page.locator("[data-scroll-root]");
  await expect(root).toHaveCSS("opacity", "1");
  await expect(root).toHaveCSS("pointer-events", "auto");
  const heading = page.locator(`[data-section="${id}"]`).locator("h1, h2").first();
  await expectSeen(heading);
  // Hit test: fails if anything covers the heading or swallows its clicks.
  await heading.click({ trial: true, timeout: 5_000 });
}

/** Image region, in pixels. */
export type Clip = { x: number; y: number; width: number; height: number };

/**
 * Decodes a PNG in the page and returns its lit-pixel count (luma above
 * `threshold`, 0–255) and mean luma, over `clip` or the whole image.
 */
export async function lightOf(
  page: Page,
  png: Buffer,
  threshold = 16,
  clip?: Clip,
): Promise<{ lit: number; mean: number }> {
  return page.evaluate(
    async ([base64, threshold, clip]) => {
      const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
      context.drawImage(bitmap, 0, 0);
      const area = clip ?? { x: 0, y: 0, width: bitmap.width, height: bitmap.height };
      const { data } = context.getImageData(area.x, area.y, area.width, area.height);
      let lit = 0;
      let sum = 0;
      for (let i = 0; i < data.length; i += 4) {
        const luma = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
        sum += luma;
        if (luma > threshold) {
          lit += 1;
        }
      }
      return { lit, mean: sum / (data.length / 4) };
    },
    [png.toString("base64"), threshold, clip ?? null] as const,
  );
}

/** What a QR reader gets from a screenshot, dark on light only: the text, or null. */
export async function readQrShot(page: Page, png: Buffer): Promise<string | null> {
  const { width, height, rgba } = await page.evaluate(async (base64) => {
    const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
    context.drawImage(bitmap, 0, 0);
    return { width: bitmap.width, height: bitmap.height, rgba: [...context.getImageData(0, 0, bitmap.width, bitmap.height).data] };
  }, png.toString("base64"));
  return jsQR(Uint8ClampedArray.from(rgba), width, height, { inversionAttempts: "dontInvert" })?.data ?? null;
}

/** Lit-pixel tolerance vs a baseline; measured clean ≤0.8%, no canvas −100%, no rings −10%. */
export const LIT_BAND = 0.03;
/** Luma (0–255) above which a pixel counts as lit. */
export const LIT_LUMA = 16;

/** Photon ring radius over the sun's radius (config.ts). */
export const RING_OVER_SUN = 0.9 / 2.3;

/** Square clip of half-size `half` around (x, y), kept inside the viewport. */
export function around(page: Page, x: number, y: number, half: number): Clip {
  const { width, height } = page.viewportSize() ?? { width: 1280, height: 720 };
  const left = Math.max(0, Math.round(x - half));
  const top = Math.max(0, Math.round(y - half));
  return {
    x: left,
    y: top,
    width: Math.min(width, Math.round(x + half)) - left,
    height: Math.min(height, Math.round(y + half)) - top,
  };
}

/** Lit-pixel counts of `clips`, all from one screenshot. */
export async function litIn(page: Page, ...clips: Clip[]): Promise<number[]> {
  const png = await page.screenshot();
  const counts: number[] = [];
  for (const clip of clips) {
    counts.push((await lightOf(page, png, LIT_LUMA, clip)).lit);
  }
  return counts;
}

export function expectWithinBand(actual: number, expected: number, label: string) {
  expect(Math.abs(actual / expected - 1), `${label}: ${actual} lit vs ${expected}`).toBeLessThan(
    LIT_BAND,
  );
}

/** The armed sun before a collapse, a clip around it, and the clip's lit-pixel count. */
export type ArmedSun = { sun: Sun; clip: Clip; lit: number };

/** Waits for the armed sun and measures it, as the baseline for expectSunRestored. */
export async function measureArmedSun(page: Page): Promise<ArmedSun> {
  const sun = await waitForArmedSun(page);
  const clip = around(page, sun.x, sun.y, sun.r * 1.3);
  const [lit] = await litIn(page, clip);
  return { sun, clip, lit };
}

/**
 * Asserts the sun is whole again after a close: idle, armed, `before`'s size,
 * and lit within LIT_BAND of `before`. Phase "idle" already means every
 * singularity value, progress and infall included, is 0.
 */
export async function expectSunRestored(
  page: Page,
  before: ArmedSun,
  label: string,
  timeout = 30_000,
): Promise<void> {
  await waitForSunPhase(page, "idle", timeout);
  await expect
    .poll(async () => (await readSun(page)).armed, { message: `${label}: armed again`, timeout })
    .toBe(true);
  const after = await readSun(page);
  expect(Math.abs(after.r - before.sun.r), `${label}: sun size`).toBeLessThan(0.5);
  await expect
    .poll(
      async () => {
        const [lit] = await litIn(page, before.clip);
        return Math.abs(lit / before.lit - 1);
      },
      { message: `${label}: sun lit vs ${before.lit} before`, timeout },
    )
    .toBeLessThan(LIT_BAND);
}

/** One `window.__sun` as recorded by recordSunFrames, with the sign-in form's state, FrameCap's `active` flag, and the page, camera and scene it was drawn on. */
export type SunFrame = Pick<Sun, "phase" | "progress" | "infall" | "x" | "y" | "r" | "earth" | "clock"> & {
  form: "none" | "inert" | "live";
  /** `window.__perf.active`, or null while `window.__perf` is unset. */
  active: boolean | null;
  origin: string;
  path: string;
  /** `window.__pose`, or null while unset. */
  pose: Pose | null;
  /** `window.__scene`, CameraDirector's sceneState(), or null while unset. */
  scene: SceneState | null;
  /** Whether `window.__hole`'s ring and disk both draw, or null while it is unset. */
  hole: boolean | null;
  /** `window.__dim`, Body's focus dims (the orbit lines' as `orbits`), or null while unset. */
  dim: Record<string, number> | null;
  /** Whether this page had asked for another page by then. */
  leaving: boolean;
  /** When it was drawn, in ms since 1970, comparable across pages. */
  at: number;
  /** The opacity of the black a page fades through when it moves to the other host's, or null while there is none. */
  curtain: number | null;
};

/**
 * Records a SunFrame each time SunGate writes `window.__sun` (once per
 * rendered frame), from now or, with `fromLoad`, from each page load; with
 * `acrossPages`, from each page load on any host, into one list.
 * Resolves with a drain: it returns the frames recorded since its last call.
 */
export async function recordSunFrames(
  page: Page,
  { fromLoad = false, acrossPages = false } = {},
): Promise<() => Promise<SunFrame[]>> {
  const install = (send: boolean) => {
    const w = window as unknown as {
      __sun?: Sun;
      __perf?: Perf;
      __pose?: Pose;
      __scene?: SceneState;
      __hole?: Hole;
      __dim?: Record<string, number>;
      __sunFrames: SunFrame[];
      __sendSunFrame: (frame: SunFrame) => void;
    };
    const frames: SunFrame[] = [];
    w.__sunFrames = frames;
    let current = w.__sun;
    let leaving = false;
    // Absent where a test takes the Navigation API away; `leaving` then stays false.
    window.navigation?.addEventListener("navigate", (event) => {
      leaving ||= !event.destination.sameDocument;
    });
    // Recorded at the write itself, so the form state is from the same moment
    // as the __sun it is paired with.
    Object.defineProperty(w, "__sun", {
      configurable: true,
      get: () => current,
      set: (sun: Sun) => {
        current = sun;
        const form = document.querySelector<HTMLElement>('[role="dialog"]');
        const curtain = document.querySelector("[data-curtain]");
        const frame: SunFrame = {
          phase: sun.phase,
          progress: sun.progress,
          infall: sun.infall,
          x: sun.x,
          y: sun.y,
          r: sun.r,
          earth: sun.earth,
          clock: sun.clock,
          form: form ? (form.inert ? "inert" : "live") : "none",
          active: w.__perf?.active ?? null,
          origin: window.location.origin,
          path: window.location.pathname,
          pose: w.__pose ?? null,
          scene: w.__scene ?? null,
          hole: w.__hole ? w.__hole.ring && w.__hole.disk : null,
          dim: w.__dim ? { ...w.__dim } : null,
          leaving,
          at: performance.timeOrigin + performance.now(),
          curtain: curtain ? Number(getComputedStyle(curtain).opacity) : null,
        };
        if (send) {
          w.__sendSunFrame(frame);
        } else {
          frames.push(frame);
        }
      },
    });
  };
  if (acrossPages) {
    const frames: SunFrame[] = [];
    await page.exposeFunction("__sendSunFrame", (frame: SunFrame) => {
      frames.push(frame);
    });
    await page.addInitScript(install, true);
    return async () => frames.splice(0);
  }
  await (fromLoad ? page.addInitScript(install, false) : page.evaluate(install, false));
  return () => page.evaluate(() => (window as unknown as { __sunFrames: SunFrame[] }).__sunFrames.splice(0));
}

/**
 * Asserts, over frames from recordSunFrames, that the sign-in form mounted
 * inert while the sun collapsed and went live only once the hole formed with
 * the planets gone.
 */
export function expectFormWaitsForPlanets(frames: SunFrame[], label: string) {
  const formed = frames.findIndex((frame) => frame.phase === "formed");
  expect(formed, `${label}: a formed frame`).toBeGreaterThan(0);
  const before = frames.slice(0, formed);
  expect(
    before.filter((frame) => frame.form === "live"),
    `${label}: live before formed`,
  ).toEqual([]);
  expect(
    frames.filter((frame) => frame.form === "live" && frame.infall < 1),
    `${label}: live before the planets are gone`,
  ).toEqual([]);
  expect(
    before.filter((frame) => frame.phase === "collapsing" && frame.form === "inert").length,
    `${label}: mounted inert while collapsing`,
  ).toBeGreaterThan(0);
}
