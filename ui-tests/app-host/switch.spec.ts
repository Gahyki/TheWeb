import { readFileSync } from "node:fs";
import { expect, type Page, type Request, type Response } from "@playwright/test";
import {
  clickSun,
  deployedCsp,
  expectSectionShown,
  lightOf,
  recordSunFrames,
  type SunFrame,
  tab,
  waitForArrival,
  waitForSunPhase,
  watchCsp,
} from "../helpers";
import { APP, APP_BUILD_DIR, newMember, SITE } from "./accounts";
import { AFTER_TRANSITION, expectLanding, openAccount, signIn, testWithoutStubs as test } from "./appHost";

// Without the API stubs, whose page.route() would turn off the HTTP cache this checks. Playwright's Chromium shares one
// HTTP cache between site.localhost and app.localhost, though they are two sites, unlike www and app on gahyki.com;
// with the cache split by site, the files would come again and these tests fail, never pass wrongly.

// Its Chromium keys that cache on a request's credentials mode only with this feature on: with it, these tests fail if
// the early fetch goes without cookies. Chromium reads only the last --enable-features, so this one keeps Playwright's.
test.use({ launchOptions: { args: ["--enable-features=CDPScreenshotNewSurface,SkipListAccountsWithoutGaiaCookies,SplitCacheByIncludeCredentials"] } });

/** The built files the app-host preview serves, from its own index.html (see playwright.config.ts), once it is built. */
const built = () =>
  [...readFileSync(new URL(`../../${APP_BUILD_DIR}/index.html`, import.meta.url), "utf8").matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map(
    ([, path]) => path,
  );

/** Asserts `response`, a page on `origin`, has vercel.json's CSP for that host, which may fetch only from itself and `partner`. */
function expectCspFor(response: Response | null, origin: string, partner: string) {
  const csp = response?.headers()["content-security-policy"];
  expect(csp, `${origin}'s CSP`).toBe(deployedCsp(origin));
  expect(csp, `${origin}'s connect-src`).toContain(`connect-src 'self' ${partner};`);
}

/** What the site may fetch from the app host: its /sign-in and built files. */
const APP_FOR_SITE = `${APP}/sign-in ${APP}/assets/`;

type Shot = { at: number; png: Buffer };

/** What the screen shows from now on, on both hosts, each with when it showed (CDP's screencast). */
async function recordScreen(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  const shots: Shot[] = [];
  cdp.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
    shots.push({ at: (metadata.timestamp ?? 0) * 1000, png: Buffer.from(data, "base64") });
    cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
  });
  await cdp.send("Page.startScreencast", { format: "png", maxWidth: 240, maxHeight: 150 });
  return shots;
}

/**
 * When this tab's pages on other hosts saw each file from `origin` arrive, as warmHost does (its resource timing
 * entry), in ms since 1970. The entry's own times, like Playwright's, miss a hold in CDP.
 */
async function watchArrivals(page: Page, origin: string) {
  const arrivals = new Map<string, number>();
  await page.exposeFunction("__reportArrival", (url: string, at: number) => arrivals.set(url, at));
  await page.addInitScript((origin) => {
    if (window.location.origin === origin) {
      return;
    }
    const report = (window as unknown as { __reportArrival: (url: string, at: number) => void }).__reportArrival;
    new PerformanceObserver((entries) => {
      for (const entry of entries.getEntries()) {
        if (entry.name.startsWith(origin)) {
          report(entry.name, performance.timeOrigin + performance.now());
        }
      }
    }).observe({ type: "resource" });
  }, origin);
  return arrivals;
}

/** Every request to `origin` from now on, in order. */
function watchRequests(page: Page, origin: string) {
  const requests: Request[] = [];
  page.on("request", (request) => {
    if (request.url().startsWith(origin)) {
      requests.push(request);
    }
  });
  return requests;
}

/**
 * Every frame each page of this tab draws from now on, on both hosts, into `frames`: `take()` brings it up to date,
 * and `shown(to)` once `to` has drawn one clear of the black.
 */
async function recordFrames(page: Page) {
  const drain = await recordSunFrames(page, { acrossPages: true });
  const frames: SunFrame[] = [];
  const take = async () => {
    frames.push(...(await drain()));
    return frames;
  };
  const shown = async (to: string) => {
    await expect
      .poll(async () => (await take()).some(({ origin, curtain }) => origin === to && curtain === 0), {
        message: `${to} never showed its scene`,
        timeout: 10_000,
      })
      .toBe(true);
    return frames;
  };
  return { frames, take, shown };
}

/** `origin`'s frames, the index of its last one still moving, and its end frame, the one after that, once drawn. */
function endOf(frames: SunFrame[], origin: string) {
  const source = frames.filter((frame) => frame.origin === origin);
  const lastMoving = source.reduce((at, { pose }, index) => (pose?.moving ? index : at), -1);
  return { source, lastMoving, end: lastMoving < 0 ? undefined : source[lastMoving + 1] };
}

/** Holds `origin`'s answers to this tab's fetches until release(): through CDP, as page.route() turns off the HTTP cache. */
async function holdFetches(page: Page, origin: string) {
  const cdp = await page.context().newCDPSession(page);
  const held: string[] = [];
  let released = false;
  const resume = (requestId: string) => cdp.send("Fetch.continueResponse", { requestId }).catch(() => {});
  cdp.on("Fetch.requestPaused", ({ requestId }) => (released ? resume(requestId) : held.push(requestId)));
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: `${origin}/*`, resourceType: "Fetch", requestStage: "Response" }] });
  return async () => {
    released = true;
    await Promise.all(held.map(resume));
  };
}

/** The paths of `requests` before the first page change among them, and its index. */
function beforePageChange(requests: Request[]) {
  const opened = requests.findIndex((request) => request.isNavigationRequest());
  return { opened, early: requests.slice(0, Math.max(opened, 0)) };
}

/**
 * Asserts the page on `from` asked `to` for `path` and the built files while its transition played, and changed page
 * only once they had arrived (with `late`, after its transition had ended), that `to`'s page then took every built file
 * from the cache, and that the screen went through black: each page drew under it from the end of the transition to
 * the first frame on `to`, once all black the screen showed nothing lit until that frame, and then `to`'s scene showed.
 */
async function expectThroughBlack(
  page: Page,
  { frames, shots, requests, arrivals }: { frames: SunFrame[]; shots: Shot[]; requests: Request[]; arrivals: Map<string, number> },
  { from, to, path, late = false }: { from: string; to: string; path: string; late?: boolean },
) {
  const { source, lastMoving, end } = endOf(frames, from);
  const destination = frames.filter(({ origin }) => origin === to);
  expect(lastMoving, `${from}'s transition`).toBeGreaterThan(0);
  expect(end, `${from}'s end frame`).toBeDefined();
  expect(source.slice(lastMoving + 1).filter(({ curtain }) => curtain !== 1), `${from}'s frames from its end on, not under the black`).toEqual([]);
  expect(destination[0]?.curtain, `${to}'s first frame, under the black`).toBe(1);

  const { opened, early } = beforePageChange(requests);
  expect(opened, `the page change to ${to}`).toBeGreaterThan(0);
  const files = built();
  expect(early.map((request) => new URL(request.url()).pathname).sort(), `what ${from} asked ${to} for first`).toEqual([path, ...files].sort());
  expect(early.filter((request) => request.method() !== "GET"), "only GETs").toEqual([]);
  expect(early[0].timing().startTime, `${from} asked during its transition`).toBeLessThan(end?.at ?? Number.NaN);
  const left = requests[opened].timing().startTime;
  for (const request of early) {
    // A request cut off after its headers gets a resource timing entry too.
    expect(request.failure(), `${request.url()} arrived`).toBeNull();
    expect(arrivals.get(request.url()), `${request.url()} arrived before the page change`).toBeLessThanOrEqual(left);
  }
  if (late) {
    const last = Math.max(...early.map((request) => arrivals.get(request.url()) ?? Number.NaN));
    expect(last, "the last of them arrived once the transition had ended").toBeGreaterThan(end?.at ?? Number.NaN);
  }

  const loaded = await page.evaluate(() =>
    performance
      .getEntriesByType("resource")
      .map((entry) => ({ path: new URL(entry.name).pathname, transfer: (entry as PerformanceResourceTiming).transferSize }))
      .filter(({ path }) => path.startsWith("/assets/")),
  );
  expect(loaded.map((file) => file.path).sort(), `${to}'s built files`).toEqual([...files].sort());
  expect(loaded.filter(({ transfer }) => transfer !== 0), `${to}'s built files not from the cache`).toEqual([]);

  // From the first all-black screen once the transition ended: the frames drawn before may still be on their way to it.
  const first = destination[0]?.at ?? Number.NaN;
  const between = shots.filter(({ at }) => at > source[lastMoving].at && at < first);
  const light = [];
  for (const shot of between) {
    light.push((await lightOf(page, shot.png)).lit);
  }
  const dark = light.indexOf(0);
  expect(dark, `an all-black screen before ${to}'s first frame`).toBeGreaterThanOrEqual(0);
  for (const [index, lit] of light.entries()) {
    if (index > dark) {
      expect(lit, `lit pixels ${Math.round(between[index].at - between[dark].at)} ms after the screen went black`).toBe(0);
    }
  }
  const final = shots.at(-1);
  expect(final && (await lightOf(page, final.png)).lit, `${to}'s scene on screen`).toBeGreaterThan(0);
}

test("the sun's collapse on the site asks early for the app host's /sign-in and files, waits for them when they come after it, and they open from the cache, through black", async ({
  page,
}) => {
  const violations = await watchCsp(page);
  const requests = watchRequests(page, APP);
  const arrivals = await watchArrivals(page, APP);
  const { frames, take, shown } = await recordFrames(page);
  expectCspFor(await page.goto(`${SITE}/system`), SITE, APP_FOR_SITE);
  await waitForArrival(page, "overview");
  await take();
  frames.length = 0;
  const shots = await recordScreen(page);
  const release = await holdFetches(page, APP);
  await clickSun(page);
  await expect
    .poll(async () => endOf(await take(), SITE).end !== undefined, { message: "the site's end frame", intervals: [50], ...AFTER_TRANSITION })
    .toBe(true);
  await release();
  await expect(page).toHaveURL(`${APP}/sign-in`, AFTER_TRANSITION);
  await waitForSunPhase(page, "formed");
  await expectThroughBlack(page, { frames: await shown(APP), shots, requests, arrivals }, { from: SITE, to: APP, path: "/sign-in", late: true });
  expect(violations, "CSP violations").toEqual([]);
});

test("the way out of the app host's /sign-in asks early for the site's page and files, which then open from the cache, through black", async ({
  page,
}) => {
  const violations = await watchCsp(page);
  const requests = watchRequests(page, SITE);
  const arrivals = await watchArrivals(page, SITE);
  const { shown } = await recordFrames(page);
  expectCspFor(await page.goto(`${APP}/sign-in`), APP, SITE);
  await waitForSunPhase(page, "formed");
  const shots = await recordScreen(page);
  await tab(page, "Experience").click();
  await expect(page).toHaveURL(`${SITE}/experience`, AFTER_TRANSITION);
  await expectSectionShown(page, "saturn");
  await expectThroughBlack(page, { frames: await shown(SITE), shots, requests, arrivals }, { from: APP, to: SITE, path: "/experience" });
  expect(violations, "CSP violations").toEqual([]);
});

test("signed out on a landing loaded through the gate, the way out of /sign-in asks early for the site's page and files under the landing's CSP", async ({
  page,
}) => {
  const member = await newMember();
  const violations = await watchCsp(page);
  const arrivals = await watchArrivals(page, SITE);
  await page.goto(`${APP}/sign-in`);
  await waitForSunPhase(page, "formed");
  await signIn(page, member);
  await expectLanding(page, member, "Member");
  const { shown } = await recordFrames(page);
  expectCspFor(await page.reload(), APP, SITE);
  await expectLanding(page, member, "Member");
  await (await openAccount(page)).getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(`${APP}/sign-in`);
  const requests = watchRequests(page, SITE);
  const shots = await recordScreen(page);
  await tab(page, "Experience").click();
  await expect(page).toHaveURL(`${SITE}/experience`, AFTER_TRANSITION);
  await expectSectionShown(page, "saturn");
  await expectThroughBlack(page, { frames: await shown(SITE), shots, requests, arrivals }, { from: APP, to: SITE, path: "/experience" });
  expect(violations, "CSP violations").toEqual([]);
});

test("a page whose host serves a newer build than the one it loaded asks the other host for its page alone, not for files that build lacks", async ({
  page,
}) => {
  const requests = watchRequests(page, APP);
  await page.goto(`${SITE}/system`);
  await waitForArrival(page, "overview");
  // The site's page now loads other files, as after a deploy.
  await page.route(`${SITE}/`, async (route) => {
    if (route.request().isNavigationRequest()) {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replaceAll("/assets/", "/assets/next-") });
  });
  await clickSun(page);
  await expect(page).toHaveURL(`${APP}/sign-in`, AFTER_TRANSITION);
  await waitForSunPhase(page, "formed");
  const { opened, early } = beforePageChange(requests);
  expect(opened, "the page change to the app host").toBeGreaterThan(0);
  expect(early.map((request) => new URL(request.url()).pathname), "what the site asked the app host for first").toEqual(["/sign-in"]);
});

test("a page whose host's page has an address it can't read asks the other host for its page alone, and still goes there", async ({
  page,
}) => {
  const requests = watchRequests(page, APP);
  await page.goto(`${SITE}/system`);
  await waitForArrival(page, "overview");
  await page.route(`${SITE}/`, (route) =>
    route.request().isNavigationRequest()
      ? route.continue()
      : route.fulfill({ contentType: "text/html", body: '<link rel="stylesheet" href="http://[x">' }),
  );
  await clickSun(page);
  await expect(page).toHaveURL(`${APP}/sign-in`, AFTER_TRANSITION);
  await waitForSunPhase(page, "formed");
  const { opened, early } = beforePageChange(requests);
  expect(opened, "the page change to the app host").toBeGreaterThan(0);
  expect(early.map((request) => new URL(request.url()).pathname), "what the site asked the app host for first").toEqual(["/sign-in"]);
});
