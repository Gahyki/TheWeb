/** Shared shapes, math, and waits for the camera-pose test hooks. */

import { expect, type Locator, type Page } from "@playwright/test";

/** Mirror of the `window.__pose` test hook written by CameraDirector. */
export type Pose = { azimuth: number; view: string; moving: boolean };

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
  /** Frame interval FrameCap chose for the current tick, in ms. */
  interval: number;
  /** Measured display vsync period (median), in ms. */
  period: number;
};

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
export const MAX_DRIFT = 0.01;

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
export async function opacityOf(locator: Locator) {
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
 * Safari zooms into smaller fields on focus) and 44px+ tall fields and buttons.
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
    expect((await button.boundingBox())?.height ?? 0, "a 44px+ button").toBeGreaterThanOrEqual(44);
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
    expect(await spacingOf(field.locator("xpath=ancestor::label[1]")), "its label's tracking").toBeGreaterThan(0);
  }
  expect(await spacingOf(container.locator('button[type="submit"]')), "the submit button's tracking").toBeGreaterThan(0);
}

/** The page's GrayText system color, as computed: what a disabled control shows under forced colors. */
export async function grayText(page: Page) {
  return page.evaluate(() => {
    const probe = document.body.appendChild(document.createElement("span"));
    probe.style.color = "GrayText";
    const { color } = getComputedStyle(probe);
    probe.remove();
    return color;
  });
}

/**
 * Waits for the flight to `id` to land, then asserts its section is really
 * shown: Playwright's visibility and viewport checks ignore opacity and
 * pointer-events.
 */
export async function expectContentShown(page: Page, id: string) {
  await waitForArrival(page, id);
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
