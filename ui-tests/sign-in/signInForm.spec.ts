import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "../pageErrors";
import { clickSun, readSun, tapSun, waitForArrival, waitForSunPhase } from "../helpers";

const UNAVAILABLE = "Sign-in is unavailable.";
const EMAIL = "owner@example.com";
const PASSWORD = "correct horse battery staple";

test.beforeEach(async ({ page }) => {
  await page.route("**/api/github", (route) =>
    route.fulfill({ json: { repos: [], contributions: null } }),
  );
  await page.route("**/api/age", (route) => route.fulfill({ json: { age: 26 } }));
});

async function openSignIn(page: Page) {
  await page.goto("/system");
  await waitForArrival(page, "overview");
  await clickSun(page);
  await waitForSunPhase(page, "formed");
  const dialog = page.getByRole("dialog", { name: "Sign in" });
  await expect(dialog.getByLabel("Email")).toBeFocused();
  await expect(page).toHaveURL("/void");
  return dialog;
}

async function fillCredentials(dialog: Locator, password = PASSWORD) {
  await dialog.getByLabel("Email").fill(EMAIL);
  await dialog.getByLabel("Password").fill(password);
}

async function expectStacked(page: Page, dialog: Locator) {
  const { width, height } = page.viewportSize() ?? { width: 0, height: 0 };
  await expect
    .poll(async () => {
      const box = await dialog.boundingBox();
      return box && [box.x, box.width];
    }, "full width")
    .toEqual([0, width]);
  await expect
    .poll(async () => Math.abs((await readSun(page)).x - width / 2), { message: "centered", timeout: 15_000 })
    .toBeLessThan(2);
  expect((await readSun(page)).y, "above the form").toBeLessThan(height * 0.4);
}

async function overflowing(dialog: Locator) {
  return dialog
    .locator("h2, label, input, button")
    .evaluateAll((elements) =>
      elements.filter((element) => element.scrollWidth > element.clientWidth).map((element) => element.outerHTML),
    );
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

async function fillHints(dialog: Locator) {
  return dialog.locator("form, input").evaluateAll(
    (elements, names) =>
      elements.map((element) =>
        Object.fromEntries(
          names.filter((name) => element.hasAttribute(name)).map((name) => [name, element.getAttribute(name)]),
        ),
      ),
    FILL_HINTS,
  );
}

test("password managers may fill and save the email and the password", async ({ page }) => {
  const dialog = await openSignIn(page);
  expect(await fillHints(dialog)).toEqual([
    {},
    { name: "email", type: "text", autocomplete: "username", inputmode: "email" },
    { name: "password", type: "password", autocomplete: "current-password" },
  ]);
});

test("Sign in says sign-in is unavailable, sends nothing, keeps what was typed, and leaves focus where it was", async ({
  page,
}) => {
  const dialog = await openSignIn(page);
  const requests: string[] = [];
  page.on("request", (request) => requests.push(`${request.method()} ${request.url()}`));
  await fillCredentials(dialog);
  const email = dialog.getByLabel("Email");
  const password = dialog.getByLabel("Password");
  const submit = dialog.getByRole("button", { name: "Sign in" });
  await submit.click();

  await expect(dialog.getByRole("alert")).toHaveText(UNAVAILABLE);
  await expect(dialog.getByRole("status")).toHaveText("");
  await expect(email).toHaveValue(EMAIL);
  await expect(password).toHaveValue(PASSWORD);
  await expect(password).not.toHaveAttribute("aria-invalid", "true");
  await expect(submit).toBeEnabled();
  await expect(submit).toBeFocused();
  for (const control of [email, password, submit]) {
    await expect(control).toHaveAccessibleDescription(UNAVAILABLE);
  }

  await password.press("Enter");
  await expect(dialog.getByRole("alert")).toHaveText(UNAVAILABLE);
  await expect(password).toBeFocused();
  await expect(submit).toBeEnabled();
  await expect(page).toHaveURL("/void");
  expect(requests).toEqual([]);
});

test("Escape inside a field closes it and gives focus back to the tab that had it", async ({ page }) => {
  const dialog = await openSignIn(page);
  await page.goBack();
  await waitForSunPhase(page, "idle");
  const tab = page.getByRole("navigation", { name: "Sections" }).getByText("Experience", { exact: true });
  await tab.focus();
  await page.goForward();
  await waitForSunPhase(page, "formed");
  await expect(dialog.getByLabel("Email")).toBeFocused();
  await dialog.getByLabel("Email").fill(EMAIL);
  await page.keyboard.press("Escape");

  await expect(page).toHaveURL("/system");
  await expect(dialog).toHaveCount(0);
  await waitForSunPhase(page, "idle");
  await expect(tab).toBeFocused();
});

test("a control focused during the collapse keeps its focus as the form appears", async ({ page }) => {
  await openSignIn(page);
  await page.keyboard.press("Escape");
  await waitForSunPhase(page, "idle");
  await clickSun(page);
  const inertWhenFocused = await page.evaluate(() => {
    const tab = [...document.querySelectorAll<HTMLElement>("nav button")].find(
      (button) => button.textContent === "Experience",
    );
    tab?.focus();
    return document.querySelector<HTMLElement>('[role="dialog"]')?.inert;
  });
  expect(inertWhenFocused, "focused before the form showed").toBe(true);
  await waitForSunPhase(page, "formed");

  const dialog = page.getByRole("dialog", { name: "Sign in" });
  await expect(dialog.getByLabel("Email")).toBeVisible();
  const tab = page.getByRole("navigation", { name: "Sections" }).getByText("Experience", { exact: true });
  await expect(tab).toBeFocused();
});

test("the pill closes it from the keyboard and hands focus to the wordmark", async ({ page }) => {
  await openSignIn(page);
  await page.getByRole("button", { name: /to system/ }).focus();
  await page.keyboard.press("Enter");
  await waitForSunPhase(page, "idle");
  await expect(page).toHaveURL("/system");
  await expect(page.getByRole("button", { name: "gahyki" })).toBeFocused();
});

test("an aria-disabled (busy) button dims, except under forced colors, where its GrayText stays at full strength", async ({
  page,
}) => {
  const dialog = await openSignIn(page);
  const submit = dialog.getByRole("button", { name: "Sign in" });
  await expect(submit).toHaveCSS("opacity", "1");
  await submit.evaluate((button) => button.setAttribute("aria-disabled", "true"));
  await expect(submit).toBeDisabled();
  await expect(submit).toHaveCSS("opacity", "0.4");
  await page.emulateMedia({ forcedColors: "active" });
  await expect(submit).toHaveCSS("opacity", "1");
});

test("fields and buttons keep a focus outline under forced colors", async ({ page }) => {
  await page.emulateMedia({ forcedColors: "active" });
  const dialog = await openSignIn(page);
  await expect(dialog.getByLabel("Email")).toHaveCSS("outline-style", "solid");
  await dialog.getByRole("button", { name: "Sign in" }).focus();
  await expect(dialog.getByRole("button", { name: "Sign in" })).toHaveCSS("outline-style", "solid");
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("the sign-in uses 16px fields with 44px+ targets, error line included", async ({ page }) => {
    await page.goto("/system");
    await waitForArrival(page, "overview");
    await tapSun(page);
    await waitForSunPhase(page, "formed");
    const dialog = page.getByRole("dialog", { name: "Sign in" });
    await expect(dialog.getByLabel("Email")).toBeFocused();
    const bar = await page.getByRole("navigation", { name: "Sections" }).boundingBox();
    const expectPhoneSized = async () => {
      for (const field of await dialog.locator("input").all()) {
        const fontSize = await field.evaluate((element) => Number.parseFloat(getComputedStyle(element).fontSize));
        expect(fontSize).toBeGreaterThanOrEqual(16);
        expect((await field.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
      }
      const boxes = await dialog.getByRole("button").evaluateAll((elements) =>
        elements.map((element) => element.getBoundingClientRect().toJSON() as DOMRect),
      );
      expect(boxes.length).toBe(1);
      for (const box of boxes) {
        expect(box.height, "44px+ tall").toBeGreaterThanOrEqual(44);
        expect(box.bottom, "clear of the tab bar").toBeLessThanOrEqual(bar?.y ?? 0);
      }
    };
    await expectPhoneSized();

    await fillCredentials(dialog);
    await dialog.getByRole("button", { name: "Sign in" }).tap();
    await expect(dialog.getByRole("alert")).toHaveText(UNAVAILABLE);
    await expectPhoneSized();
  });
});

test.describe("phone on its side", () => {
  test.use({ viewport: { width: 844, height: 390 }, isMobile: true, hasTouch: true });

  test("the sign-in fits beside the black hole, error line included", async ({ page }) => {
    await page.goto("/system");
    await waitForArrival(page, "overview");
    await tapSun(page);
    const dialog = page.getByRole("dialog", { name: "Sign in" });
    await waitForSunPhase(page, "formed");
    await expect(dialog.getByLabel("Email")).toBeFocused();
    const hole = await readSun(page);
    await fillCredentials(dialog, "not the password");
    await dialog.getByRole("button", { name: "Sign in" }).tap();
    await expect(dialog.getByRole("alert")).toHaveText(UNAVAILABLE);

    const bar = await page.getByRole("navigation", { name: "Sections" }).boundingBox();
    const back = await page.getByRole("button", { name: "Back to the solar system" }).boundingBox();
    expect(bar && back).toBeTruthy();
    const parts = await dialog
      .locator("h2, input, button, [role=alert]")
      .evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().toJSON()));
    expect(parts.length).toBe(5);
    for (const part of parts as DOMRect[]) {
      expect(part.top, "below the top edge").toBeGreaterThanOrEqual(0);
      expect(part.bottom, "above the tab bar").toBeLessThanOrEqual(bar?.y ?? 0);
      expect(part.right, "left of the back button").toBeLessThanOrEqual(back?.x ?? 0);
      expect(part.left, "right of the disk").toBeGreaterThan(hole.x + hole.r * (3.2 / 2.3));
    }
  });

  test("on a shorter screen a drag scrolls the error line into view", async ({ page }) => {
    await page.setViewportSize({ width: 667, height: 320 });
    await page.goto("/system");
    await waitForArrival(page, "overview");
    await tapSun(page);
    const dialog = page.getByRole("dialog", { name: "Sign in" });
    await waitForSunPhase(page, "formed");
    await expect(dialog.getByLabel("Email")).toBeFocused();
    await fillCredentials(dialog, "not the password");
    await dialog.getByRole("button", { name: "Sign in" }).tap();
    const alert = dialog.getByRole("alert");
    await expect(alert).toHaveText(UNAVAILABLE);

    const bar = (await page.getByRole("navigation", { name: "Sections" }).boundingBox())?.y ?? 0;
    const alertBottom = async () => {
      const box = await alert.boundingBox();
      return (box?.y ?? 0) + (box?.height ?? 0);
    };
    expect(await alertBottom(), "starts under the tab bar").toBeGreaterThan(bar);
    const heading = await dialog.getByRole("heading").boundingBox();
    expect(heading?.y ?? -1, "the top is on screen").toBeGreaterThanOrEqual(0);

    const cdp = await page.context().newCDPSession(page);
    const from = (await dialog.getByLabel("Password").boundingBox()) ?? { x: 0, y: 0 };
    const x = from.x + 10;
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: from.y }] });
    for (let step = 1; step <= 12; step += 1) {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x, y: from.y - step * 12 }],
      });
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect.poll(alertBottom, "scrolled above the tab bar").toBeLessThanOrEqual(bar);
  });

  test("at 568x320, the smallest phone on its side, the sign-in still sits beside the black hole; narrower, it stacks", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 568, height: 320 });
    await page.goto("/system");
    await waitForArrival(page, "overview");
    await tapSun(page);
    const dialog = page.getByRole("dialog", { name: "Sign in" });
    await waitForSunPhase(page, "formed");
    await expect(dialog.getByLabel("Email")).toBeFocused();
    const hole = await readSun(page);
    expect(hole.x, "left of center").toBeLessThan(568 * 0.4);
    expect(Math.abs(hole.y - 160), "mid-height").toBeLessThan(2);
    const box = await dialog.boundingBox();
    expect(box?.width, "the right-hand column").toBeLessThan(568 * 0.5);
    const email = await dialog.getByLabel("Email").boundingBox();
    expect(email?.x ?? 0, "right of the disk").toBeGreaterThan(hole.x + hole.r * (3.2 / 2.3));
    expect(await overflowing(dialog)).toEqual([]);

    await page.setViewportSize({ width: 455, height: 256 });
    await expectStacked(page, dialog);
  });
});

test.describe("a short, narrow window, like a desktop zoomed to 300-400%", () => {
  for (const viewport of [
    { width: 320, height: 256 },
    { width: 455, height: 256 },
  ]) {
    test.describe(`${viewport.width}x${viewport.height}`, () => {
      test.use({ viewport });

      test("stacks the sign-in under the black hole, every field fits, and the error line scrolls into view", async ({
        page,
      }) => {
        const dialog = await openSignIn(page);
        await expectStacked(page, dialog);
        await fillCredentials(dialog, "not the password");
        expect(await overflowing(dialog)).toEqual([]);

        await dialog.getByRole("button", { name: "Sign in" }).click();
        const alert = dialog.getByRole("alert");
        await expect(alert).toHaveText(UNAVAILABLE);
        const bar = (await page.getByRole("navigation", { name: "Sections" }).boundingBox())?.y ?? 0;
        const alertBottom = async () => {
          const box = await alert.boundingBox();
          return (box?.y ?? 0) + (box?.height ?? 0);
        };
        const password = (await dialog.getByLabel("Password").boundingBox()) ?? { x: 0, y: 0 };
        await page.mouse.move(password.x + 10, password.y + 10);
        await expect
          .poll(async () => {
            await page.mouse.wheel(0, 40);
            return alertBottom();
          }, "scrolled above the tab bar")
          .toBeLessThanOrEqual(bar);
        expect(await overflowing(dialog)).toEqual([]);
      });
    });
  }
});
