import { expect, type Page } from "@playwright/test";
import { test } from "../authStubs";
import type { Hole, Perf, Pose } from "../helpers";
import { clickSun, tapSun, waitForSunPhase } from "../helpers";

/**
 * Performance validations built on deterministic invariants — frame-pacing
 * decisions, draw-call budgets, and resource counts — which hold on any
 * machine, unlike wall-clock benchmarks that would flake on
 * software-rendered CI runners.
 *
 * Budgets come from measured values (overview 44 / focused 37–49 draw
 * calls, 69 geometries + 5 textures after a full tour) plus headroom; a
 * breach means something structural regressed (culling broken, a
 * component leaking geometry, runaway draw calls), not that a runner was
 * slow.
 */

const readPerf = () => (window as unknown as { __perf?: Perf }).__perf;
const readHole = () => (window as unknown as { __hole?: Hole }).__hole;
const readAuthListeners = () =>
  (window as unknown as { __auth?: { listeners: number } }).__auth?.listeners ?? null;

test.beforeEach(async ({ page }) => {
  await page.route("**/api/github", (route) =>
    route.fulfill({ json: { repos: [], contributions: null } }),
  );
  await page.route("**/api/age", (route) => route.fulfill({ json: { age: 26 } }));
});

async function waitForView(page: Page, view: string, timeout = 30_000) {
  await page.waitForFunction(
    (target) => {
      const pose = (window as unknown as { __pose?: Pose }).__pose;
      return pose !== undefined && pose.view === target && !pose.moving;
    },
    view,
    { timeout },
  );
}

/** FrameCap's contract: a whole number of measured vsyncs per render —
 * nearest divisor to 90fps in motion, at or below 45fps when settled. */
function expectedVsyncs(perf: Perf, active: boolean): number {
  return active
    ? Math.max(1, Math.round(1000 / 90 / perf.period))
    : Math.max(1, Math.ceil(1000 / 45 / perf.period - 0.05));
}

function expectWholeVsyncs(perf: Perf, active: boolean, label: string) {
  expect(perf.period, `${label}: measured vsync period`).toBeGreaterThan(2);
  const vsyncs = perf.interval / perf.period;
  expect(Math.abs(vsyncs - Math.round(vsyncs)), `${label}: whole vsyncs`).toBeLessThan(1e-6);
  expect(Math.round(vsyncs), `${label}: vsyncs per render`).toBe(expectedVsyncs(perf, active));
}

test("the render loop paces on whole vsyncs and slows down when settled", async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto("/");
  await waitForView(page, "earth");
  // Settled: idle pacing (period needs a moment to converge).
  await expect
    .poll(
      async () => {
        const perf = (await page.evaluate(readPerf)) as Perf;
        return Math.round(perf.interval / perf.period) === expectedVsyncs(perf, false);
      },
      { timeout: 10_000 },
    )
    .toBe(true);
  const idle = (await page.evaluate(readPerf)) as Perf;
  expectWholeVsyncs(idle, false, "settled");

  // In flight: active pacing, never slower than idle.
  await page
    .getByRole("navigation", { name: "Sections" })
    .getByText("Experience", { exact: true })
    .click();
  const handle = await page.waitForFunction(
    () => {
      const pose = (window as unknown as { __pose?: Pose }).__pose;
      const perf = (window as unknown as { __perf?: Perf }).__perf;
      return pose?.moving === true && perf !== undefined ? perf : null;
    },
    undefined,
    { timeout: 20_000 },
  );
  const flight = (await handle.jsonValue()) as Perf;
  expectWholeVsyncs(flight, true, "in flight");
  // Compare vsync counts, not milliseconds: the median period drifts by
  // fractions of a millisecond between the two samples.
  expect(
    Math.round(flight.interval / flight.period),
    "flight renders at least as often as idle",
  ).toBeLessThanOrEqual(Math.round(idle.interval / idle.period));

  // Settled again: back to idle pacing.
  await waitForView(page, "saturn");
  await expect
    .poll(
      async () => {
        const perf = (await page.evaluate(readPerf)) as Perf;
        return Math.round(perf.interval / perf.period) === expectedVsyncs(perf, false);
      },
      { timeout: 10_000 },
    )
    .toBe(true);
});

async function expectIdlePacing(page: Page, label: string) {
  await expect
    .poll(
      async () => {
        const perf = (await page.evaluate(readPerf)) as Perf;
        const vsyncs = Math.round(perf.interval / perf.period);
        return !perf.active && vsyncs === expectedVsyncs(perf, false);
      },
      { message: `${label}: idle pacing`, timeout: 10_000 },
    )
    .toBe(true);
  expectWholeVsyncs((await page.evaluate(readPerf)) as Perf, false, label);
}

test("a scroll left between two sections stops counting once they close", async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto("/experience");
  await waitForView(page, "saturn");
  await page.evaluate(() => {
    const root = document.querySelector("[data-scroll-root]") as HTMLElement;
    const from = document.querySelector('[data-section="saturn"]') as HTMLElement;
    const to = document.querySelector('[data-section="jupiter"]') as HTMLElement;
    root.scrollTop = (from.offsetTop + to.offsetTop) / 2;
  });
  await page.waitForFunction(
    () => {
      const pose = (window as unknown as { __pose?: Pose }).__pose;
      const perf = (window as unknown as { __perf?: Perf }).__perf;
      return pose?.view === "saturn" && !pose.moving && perf?.active === true;
    },
    undefined,
    { timeout: 10_000 },
  );

  await page.keyboard.press("Escape");
  await waitForView(page, "overview");
  await expectIdlePacing(page, "overview");

  await clickSun(page);
  await waitForSunPhase(page, "formed");
  await expectIdlePacing(page, "black hole open");
});

test("every view stays inside the draw-call budget", async ({ page }) => {
  test.setTimeout(60_000);
  // Deterministic epoch so the planet arrangement (and thus what is in
  // frame) is identical every run.
  for (const [path, view] of [
    ["/system?det=1", "overview"],
    ["/?det=1", "earth"],
    ["/experience?det=1", "saturn"],
  ] as const) {
    await page.goto(path);
    await waitForView(page, view);
    await page.waitForTimeout(500);
    const perf = (await page.evaluate(readPerf)) as Perf;
    // Floor guards a broken probe or blank scene; ceiling guards runaway
    // draw calls and a disabled dissolve-culling path.
    expect(perf.calls, `draw calls at ${path}`).toBeGreaterThan(10);
    expect(perf.calls, `draw calls at ${path}`).toBeLessThan(70);
  }
});

test("repeat visits leak no GPU resources, JS heap, DOM nodes, or listeners", async ({
  page,
}) => {
  test.setTimeout(180_000);
  // CDP gives the renderer-process truth: heap after a forced GC, live DOM
  // node count, and attached event listeners — all deterministic at a
  // given app state, unlike wall-clock CPU numbers.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  await cdp.send("HeapProfiler.enable");
  const snapshot = async () => {
    await cdp.send("HeapProfiler.collectGarbage");
    const { metrics } = await cdp.send("Performance.getMetrics");
    const metric = (name: string) => metrics.find((m) => m.name === name)?.value ?? Number.NaN;
    return {
      heapBytes: metric("JSHeapUsedSize"),
      nodes: metric("Nodes"),
      listeners: metric("JSEventListeners"),
    };
  };

  await page.goto("/");
  await waitForView(page, "earth");

  const tour = async () => {
    for (const [label, view] of [
      ["Experience", "saturn"],
      ["How I Think", "jupiter"],
      ["GitHub", "mars"],
      ["Contact", "sun"],
      ["Home", "earth"],
    ] as const) {
      await page
        .getByRole("navigation", { name: "Sections" })
        .getByText(label, { exact: true })
        .click();
      await waitForView(page, view);
    }
    await page.keyboard.press("Escape");
    await waitForView(page, "overview");
    await page.waitForTimeout(500);
    return (await page.evaluate(readPerf)) as Perf;
  };

  // Everything a tour can lazily create exists after the first pass; a
  // second identical pass growing any of these counts is a leak.
  const first = await tour();
  const firstProcess = await snapshot();
  const second = await tour();
  const secondProcess = await snapshot();

  expect(second.geometries, "geometries after second tour").toBeLessThanOrEqual(first.geometries);
  expect(second.textures, "textures after second tour").toBeLessThanOrEqual(first.textures);
  expect(first.geometries, "absolute geometry count").toBeLessThan(100);

  // Post-GC heap may still wobble a little run to run; two megabytes of
  // slack stays far below any real per-tour leak compounding over visits.
  expect(secondProcess.heapBytes, "JS heap after second tour").toBeLessThanOrEqual(
    firstProcess.heapBytes + 2 * 1024 * 1024,
  );
  expect(secondProcess.nodes, "DOM nodes after second tour").toBeLessThanOrEqual(
    firstProcess.nodes,
  );
  expect(secondProcess.listeners, "event listeners after second tour").toBeLessThanOrEqual(
    firstProcess.listeners,
  );
});

test("black hole cycles leak no GPU resources or listeners and stay in budget", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  await cdp.send("HeapProfiler.enable");
  const snapshot = async () => {
    await cdp.send("HeapProfiler.collectGarbage");
    const { metrics } = await cdp.send("Performance.getMetrics");
    const metric = (name: string) => metrics.find((m) => m.name === name)?.value ?? Number.NaN;
    return { nodes: metric("Nodes"), listeners: metric("JSEventListeners") };
  };
  const authListeners = () => page.evaluate(readAuthListeners);

  await page.goto("/system?det=1");
  await waitForView(page, "overview");
  await page.waitForTimeout(500);
  const rest = ((await page.evaluate(readPerf)) as Perf).calls;
  expect(await page.evaluate(readHole), "black hole drawn at rest").toMatchObject({ ring: false, disk: false });

  const cycle = async () => {
    await clickSun(page);
    await waitForSunPhase(page, "formed");
    await page.waitForTimeout(500);
    const open = (await page.evaluate(readPerf)) as Perf;
    expect(await page.evaluate(readHole), "black hole drawn when open").toMatchObject({ ring: true, disk: true });
    expect(open.calls, "draw calls with the black hole open").toBeGreaterThanOrEqual(9);
    expect(open.calls, "draw calls with the black hole open").toBeLessThanOrEqual(11);
    expect(await authListeners(), "auth listeners while open").toBe(1);
    await page.keyboard.press("Escape");
    await waitForSunPhase(page, "idle");
    await page.waitForTimeout(500);
    const closed = (await page.evaluate(readPerf)) as Perf;
    expect(closed.calls, "draw calls at rest after a close").toBe(rest);
    expect(await page.evaluate(readHole), "black hole drawn after a close").toMatchObject({ ring: false, disk: false });
    expect(await authListeners(), "auth listeners after a close").toBe(0);
    return closed;
  };

  const first = await cycle();
  const firstProcess = await snapshot();
  await cycle();
  const second = await cycle();
  const secondProcess = await snapshot();

  expect(second.geometries, "geometries after more cycles").toBeLessThanOrEqual(first.geometries);
  expect(second.textures, "textures after more cycles").toBeLessThanOrEqual(first.textures);
  expect(secondProcess.nodes, "DOM nodes after more cycles").toBeLessThanOrEqual(
    firstProcess.nodes,
  );
  expect(secondProcess.listeners, "event listeners after more cycles").toBeLessThanOrEqual(
    firstProcess.listeners,
  );
});

async function expectNoProgramsBuiltByFirstCollapse(
  page: Page,
  open: (page: Page) => Promise<void>,
) {
  await page.goto("/system?det=1");
  await waitForView(page, "overview", 90_000);
  await page.waitForFunction(
    () => (window as unknown as { __hole?: Hole }).__hole?.warm === true,
    undefined,
    { timeout: 30_000 },
  );
  await page.evaluate(() => {
    const seen: number[] = [];
    (window as unknown as { __programsSeen: number[] }).__programsSeen = seen;
    let last: Perf | undefined;
    const tick = () => {
      const perf = (window as unknown as { __perf?: Perf }).__perf;
      if (perf && perf !== last) {
        last = perf;
        seen.push(perf.programs);
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  const warm = ((await page.evaluate(readPerf)) as Perf).programs;
  expect(warm, "programs before the collapse").toBeGreaterThan(0);

  await open(page);
  await waitForSunPhase(page, "formed", 90_000);
  await page.waitForFunction(() => {
    const hole = (window as unknown as { __hole?: Hole }).__hole;
    return hole?.ring === true && hole.disk === true;
  });
  const drawn = await page.evaluate(
    () => (window as unknown as { __programsSeen: number[] }).__programsSeen.length,
  );
  await page.waitForFunction(
    (count) =>
      (window as unknown as { __programsSeen: number[] }).__programsSeen.length >= count + 3,
    drawn,
  );
  const seen = await page.evaluate(
    () => (window as unknown as { __programsSeen: number[] }).__programsSeen,
  );
  expect(Math.max(...seen), "programs once the black hole has drawn").toBe(warm);
}

test.describe("the first collapse finds the black hole's programs already built", () => {
  test.describe("with bloom", () => {
    test.use({ reducedMotion: "no-preference", viewport: { width: 960, height: 600 } });

    test("on a desktop in full motion", async ({ page }) => {
      test.setTimeout(240_000);
      await expectNoProgramsBuiltByFirstCollapse(page, clickSun);
    });
  });

  test("without bloom, under reduced motion", async ({ page }) => {
    test.setTimeout(60_000);
    await expectNoProgramsBuiltByFirstCollapse(page, clickSun);
  });

  test.describe("without bloom, on a phone", () => {
    test.use({
      reducedMotion: "no-preference",
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });

    test("in full motion", async ({ page }) => {
      test.setTimeout(240_000);
      await expectNoProgramsBuiltByFirstCollapse(page, tapSun);
    });
  });
});

test("the canvas backing store respects the pixel budget", async ({ browser }) => {
  test.setTimeout(60_000);
  // 4K @150% (trimmed) and a Retina Mac (untouched), as real browser
  // viewports: the canvas's own width×height is the backing store.
  for (const [width, height, scale, maxPixels, minPixels] of [
    [2560, 1440, 1.5, 6_000_000 * 1.01, 5_000_000],
    [1512, 982, 2, 1512 * 982 * 4 * 1.01, 1512 * 982 * 4 * 0.99],
  ] as const) {
    const context = await browser.newContext({
      viewport: { width, height },
      deviceScaleFactor: scale,
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    await page.route("**/api/github", (route) =>
      route.fulfill({ json: { repos: [], contributions: null } }),
    );
    await page.route("**/api/age", (route) => route.fulfill({ json: { age: 26 } }));
    await page.goto("/?det=1");
    await waitForView(page, "earth");
    const pixels = await page
      .locator("canvas")
      .evaluate((canvas: HTMLCanvasElement) => canvas.width * canvas.height);
    expect(pixels, `${width}x${height}@${scale} backing store`).toBeLessThanOrEqual(maxPixels);
    expect(pixels, `${width}x${height}@${scale} backing store`).toBeGreaterThanOrEqual(minPixels);
    await context.close();
  }
});
