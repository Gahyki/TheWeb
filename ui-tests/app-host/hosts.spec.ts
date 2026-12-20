import { expect } from "@playwright/test";
import { inviteLink } from "../../src/contract/registration";
import { forLocalPair, holdsOn, vercelDestination } from "../../src/hosts";
import vercel from "../../vercel.json" with { type: "json" };
import { type Pose, recordSunFrames, type Sun, tab, waitForArrival, waitForSunPhase } from "../helpers";
import { APP, newInvite, newMember, PREVIEW_PORT, SITE } from "./accounts";
import { expectLanding, register, signIn, test } from "./appHost";

/** vercel.json's redirect for `path` on the site, to the local pair's app host: `vite preview` applies only the app host's. */
function redirectOnSite(path: string) {
  const site = new URL(SITE);
  for (const rule of vercel.redirects) {
    const location = vercelDestination(rule, path);
    if (location !== null && holdsOn(rule, site.hostname)) {
      return { status: rule.permanent ? 308 : 307, headers: { location: forLocalPair(location, site) } };
    }
  }
  throw new Error(`vercel.json has no redirect for the site's ${path}.`);
}

test("the sun on the site does nothing while the camera flies", async ({ page }) => {
  await page.goto(`${SITE}/system`);
  await waitForArrival(page, "overview");
  const clicked = page.evaluate(
    () =>
      new Promise<string | undefined>((resolve, reject) => {
        const deadline = performance.now() + 10_000;
        const tick = () => {
          const sun = (window as unknown as { __sun?: Sun }).__sun;
          const pose = (window as unknown as { __pose?: Pose }).__pose;
          if (sun && pose?.view === "saturn" && pose.moving) {
            const target = document.elementFromPoint(sun.x, sun.y);
            const init = { bubbles: true, isPrimary: true, button: 0, pointerId: 1, clientX: sun.x, clientY: sun.y };
            target?.dispatchEvent(new PointerEvent("pointerdown", init));
            target?.dispatchEvent(new PointerEvent("pointerup", init));
            resolve(target?.tagName);
          } else if (performance.now() > deadline) {
            reject(new Error("no flight to Saturn"));
          } else {
            requestAnimationFrame(tick);
          }
        };
        requestAnimationFrame(tick);
      }),
  );
  await tab(page, "Experience").click();
  expect(await clicked, "clicked element").toBe("CANVAS");
  await waitForArrival(page, "saturn");
  await expect(page).toHaveURL(`${SITE}/experience`);
});

test("an invite link to the site's /sign-in opens the registration on the app host, which plays its own way in, and the invite leaves the address bar", async ({
  page,
}) => {
  const invite = await newInvite();
  const frames = await recordSunFrames(page, { acrossPages: true });
  await page.goto(`${SITE}/sign-in#invite=${invite.token}`);
  await expect(page).toHaveURL(`${APP}/sign-in`);
  await waitForSunPhase(page, "formed");
  const dialog = page.getByRole("dialog", { name: "Create account" });
  await expect(dialog.getByLabel("Email")).toHaveValue(invite.email);
  expect(new URL(page.url()).hash).toBe("");
  const drawn = await frames();
  expect(drawn.filter(({ origin }) => origin !== APP), "frames off the app host").toEqual([]);
  expect(drawn.filter(({ phase }) => phase === "collapsing").length, "the app host's own way in").toBeGreaterThan(0);
});

test("vercel.json's 307 from the site's /sign-in keeps an invite link's fragment, though its Location has none", async ({
  page,
}) => {
  const invite = await newInvite();
  const redirect = redirectOnSite("/sign-in");
  expect(redirect).toEqual({ status: 307, headers: { location: `${APP}/sign-in` } });
  await page.route(`${SITE}/sign-in`, (route) => route.fulfill(redirect));
  const response = await page.goto(`${SITE}/sign-in#invite=${invite.token}`);
  expect(response?.request().redirectedFrom()?.url()).toBe(`${SITE}/sign-in`);
  await waitForSunPhase(page, "formed");
  await expect(page).toHaveURL(`${APP}/sign-in`);
  await expect(page.getByRole("dialog", { name: "Create account" }).getByLabel("Email")).toHaveValue(invite.email);
});

test("the link owner:invite prints opens the registration at /sign-in, and the invite leaves the address bar", async ({ page }) => {
  const invite = await newInvite();
  const link = inviteLink(APP, invite.token);
  expect(link).toBe(`${APP}/sign-in#invite=${invite.token}`);
  await page.goto(link);
  await waitForSunPhase(page, "formed");
  await expect(page.getByRole("dialog", { name: "Create account" }).getByLabel("Email")).toHaveValue(invite.email);
  await expect(page).toHaveURL(`${APP}/sign-in`);
});

test("an invite link to the site's /void gets what any unknown path gets: Home, without the invite", async ({ page }) => {
  const invite = await newInvite();
  for (const path of ["/void", "/nope"]) {
    await page.goto(`${SITE}${path}#invite=${invite.token}`);
    await expect(page, path).toHaveURL(`${SITE}/`);
    await waitForArrival(page, "earth");
  }
});

test("signed out, an invite link to the app host's /void gets what any unknown path gets: the gate's redirect to /sign-in, which keeps the invite", async ({
  page,
}) => {
  const invite = await newInvite();
  for (const path of ["/void", "/nope"]) {
    const response = await page.goto(`${APP}${path}#invite=${invite.token}`);
    const first = await response?.request().redirectedFrom()?.response();
    expect(first?.status(), path).toBe(302);
    await expect(page, path).toHaveURL(`${APP}/sign-in`);
    await waitForSunPhase(page, "formed");
    await expect(page.getByRole("dialog", { name: "Create account" }).getByLabel("Email"), path).toHaveValue(invite.email);
  }
});

test("signed in, an invite link to the app host's /void gets what any unknown path gets: the gate's 404", async ({ page }) => {
  const member = await newMember();
  await page.goto(`${APP}/sign-in`);
  await waitForSunPhase(page, "formed");
  await signIn(page, member);
  await expectLanding(page, member, "Member");
  const invite = await newInvite();
  for (const path of ["/void", "/nope"]) {
    const response = await page.goto(`${APP}${path}#invite=${invite.token}`);
    expect(response?.status(), path).toBe(404);
    expect(await response?.text(), path).toBe("Not found.");
  }
});

test("closing the sign-in on the app host goes back to the site", async ({ page }) => {
  await page.goto(`${APP}/sign-in`);
  await waitForSunPhase(page, "formed");
  await page.keyboard.press("Escape");
  // The sun re-forms on the app host first (transitions.spec.ts).
  await expect(page).toHaveURL(`${SITE}/system`, { timeout: 30_000 });
  await waitForArrival(page, "overview");
});

test("without WebGL, the app host's /sign-in gives its history entry to the site's overview, so Back still works", async ({ page }) => {
  await page.addInitScript(() => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, contextId: string, options?: unknown) {
      return /^(experimental-)?webgl2?$/.test(contextId) ? null : getContext.call(this, contextId, options);
    } as typeof HTMLCanvasElement.prototype.getContext;
  });
  await page.goto(`${SITE}/experience`);
  await page.goto(`${APP}/sign-in`);
  await expect(page).toHaveURL(`${SITE}/system`);
  await page.goBack();
  await expect(page).toHaveURL(`${SITE}/experience`);
});

test("closing a registration on the app host keeps it in place, so it can be opened again", async ({ page }) => {
  const invite = await newInvite();
  await page.goto(`${APP}/sign-in#invite=${invite.token}`);
  await waitForSunPhase(page, "formed");
  const dialog = page.getByRole("dialog", { name: "Create account" });
  await expect(dialog.getByLabel("Email")).toHaveValue(invite.email);
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(`${APP}/system`);
  await page.goBack();
  await expect(page).toHaveURL(`${APP}/sign-in`);
  await waitForSunPhase(page, "formed");
  await expect(dialog.getByLabel("Email")).toHaveValue(invite.email);
});

test("after a registration's Sign in, Forward to a site page takes over that entry, so one Back returns to /sign-in", async ({
  page,
}) => {
  const invite = await newInvite();
  await page.goto(`${APP}/sign-in#invite=${invite.token}`);
  await waitForSunPhase(page, "formed");
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(`${APP}/system`);
  await page.goBack();
  await expect(page).toHaveURL(`${APP}/sign-in`);
  await waitForSunPhase(page, "formed");
  await register(page, invite, "a long passphrase for the app host");
  await page.getByRole("dialog", { name: "Create account" }).getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("dialog", { name: "Sign in" }).getByLabel("Email")).toHaveValue(invite.email);

  await page.goForward();
  await expect(page).toHaveURL(`${SITE}/system`, { timeout: 30_000 });
  await page.goBack();
  await expect(page).toHaveURL(`${APP}/sign-in`);
});

test("on the app host, Contact links to the site's form in a new tab, and the held registration stays", async ({ page }) => {
  const invite = await newInvite();
  await page.goto(`${APP}/sign-in#invite=${invite.token}`);
  await waitForSunPhase(page, "formed");
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(`${APP}/system`);
  await tab(page, "Contact").click();
  await expect(page).toHaveURL(`${APP}/contact`);
  const link = page.getByRole("link", { name: `${new URL(SITE).host}/contact (opens a new tab)`, exact: true });
  await expect(link).toHaveAttribute("href", `${SITE}/contact`);
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(page.getByRole("button", { name: "Send message" })).toHaveCount(0);

  const [site] = await Promise.all([page.context().waitForEvent("page"), link.click()]);
  await expect(site).toHaveURL(`${SITE}/contact`);
  await expect(site.getByRole("button", { name: "Send message" })).toBeVisible();
  await site.close();

  await page.goBack();
  await page.goBack();
  await expect(page).toHaveURL(`${APP}/sign-in`);
  await waitForSunPhase(page, "formed");
  await expect(page.getByRole("dialog", { name: "Create account" }).getByLabel("Email")).toHaveValue(invite.email);
});

test("as in vercel.json, the app host sends the resume's pages to the site, and the site has no sign-in API", async ({ request }) => {
  // Node may not resolve *.localhost, so these go to the preview's address with the host named.
  const at = (host: string, path: string, method = "GET") =>
    request.fetch(`http://127.0.0.1:${PREVIEW_PORT}${path}`, { method, headers: { host: new URL(host).host }, maxRedirects: 0 });
  for (const path of ["/system", "/experience", "/thinking", "/github", "/contact", "/home"]) {
    const response = await at(APP, path);
    expect(response.status(), path).toBe(307);
    expect(response.headers().location, path).toBe(`${SITE}${path}`);
  }
  expect((await at(APP, "/sign-in")).status()).toBe(200);
  // /void is any unknown path: on the app host the gate's, on the site the resume's page.
  for (const host of [APP, SITE]) {
    const [old, unknown] = [await at(host, "/void"), await at(host, "/nope")];
    expect(old.status(), host).toBe(unknown.status());
    expect(old.headers().location, host).toBe(unknown.headers().location);
    expect(old.headers()["content-security-policy"], host).toBe(unknown.headers()["content-security-policy"]);
    expect(await old.text(), host).toBe(await unknown.text());
  }
  expect((await at(APP, "/void")).headers().location).toBe("/sign-in");
  expect((await at(SITE, "/void")).status()).toBe(200);
  expect((await at(APP, "/api/auth/get-session")).status()).toBe(200);
  expect((await at(APP, "/api/me")).status()).toBe(401);
  expect((await at(SITE, "/api/auth/get-session")).status()).toBe(404);
  expect((await at(SITE, "/api/auth/sign-in/email", "POST")).status()).toBe(404);
  expect((await at(SITE, "/api/me")).status()).toBe(404);
  // The account's own routes: on the app host, the guard refuses a JSON POST without the page's Origin; the site has none.
  for (const path of ["/api/auth/account/name", "/api/auth/account/delete"]) {
    const post = (host: string) =>
      request.post(`http://127.0.0.1:${PREVIEW_PORT}${path}`, {
        headers: { host: new URL(host).host, "content-type": "application/json" },
        data: "{}",
        maxRedirects: 0,
      });
    expect((await post(APP)).status(), path).toBe(403);
    expect((await post(SITE)).status(), path).toBe(404);
  }
  expect((await at(SITE, "/api/health")).status()).toBe(200);
});
