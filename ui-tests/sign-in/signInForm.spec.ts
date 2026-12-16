import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "../fixtures";
import {
  bottomOf,
  clickSun,
  expectNormalLetterSpacing,
  expectOutlineOnFocus,
  expectPasswordShown,
  expectSeen,
  expectStacked,
  expectTouchSized,
  fillHints,
  PASSWORD_STEP_HINTS,
  type Pose,
  readSun,
  selection,
  systemColor,
  tab,
  tabBarTop,
  tapSun,
  waitForArrival,
  waitForSunPhase,
} from "../helpers";

const UNAVAILABLE = "Sign-in is unavailable.";
const EMAIL = "owner@example.com";
// The typed-fit checks type a 19-character address.
const LONGER_EMAIL = "abcdefghi@gmail.com";
// Short enough to fit the narrowest stacked field without scrolling.
const PASSWORD = "correct horse 42";
const SIGN_IN_TITLE = "Sign in — Jason Kim";
const SYSTEM_TITLE = "Solar System — Jason Kim";

// The server before sign-in is set up: every sign-in call fails.
test.beforeEach(async ({ page }) => {
  await page.route("**/api/me", (route) =>
    route.fulfill({ status: 503, json: { error: "Sign-in is not configured.", code: "not_configured" } }),
  );
  await page.route("**/api/auth/**", (route) =>
    route.fulfill({ status: 503, json: { error: "Sign-in is not configured." } }),
  );
});

/** Opens the sign-in as a visitor does: a click on the overview's sun, or a tap with `tap`. */
async function openSignIn(page: Page, { tap = false } = {}) {
  await page.goto("/system");
  await waitForArrival(page, "overview");
  await (tap ? tapSun(page) : clickSun(page));
  await waitForSunPhase(page, "formed");
  const dialog = page.getByRole("dialog", { name: "Sign in" });
  await expect(dialog.getByLabel("Email")).toBeFocused();
  await expect(page).toHaveURL("/void");
  await expect(page).toHaveTitle(SIGN_IN_TITLE);
  await expectSeen(dialog.getByRole("button", { name: "Sign in" }));
  return dialog;
}

async function fillCredentials(dialog: Locator, email = EMAIL) {
  await dialog.getByLabel("Email").fill(email);
  await dialog.getByLabel("Password").fill(PASSWORD);
}

/** The top of the form, the first thing in the sign-in. */
async function formTop(dialog: Locator) {
  return (await dialog.locator("form").boundingBox())?.y ?? Number.NaN;
}

/** How far the sign-in has scrolled. A column that fits is centered, so its top moves without a scroll. */
async function scrolledBy(dialog: Locator) {
  return dialog.evaluate((node) => node.parentElement?.scrollTop ?? Number.NaN);
}

async function expectTabbedAboveBar(page: Page, dialog: Locator, bar: number) {
  for (const control of [
    dialog.getByLabel("Password"),
    dialog.getByRole("button", { name: "Show password" }),
    dialog.getByRole("button", { name: "Sign in" }),
  ]) {
    await page.keyboard.press("Tab");
    await expect(control).toBeFocused();
    expect(await bottomOf(control), "the focused control is above the tab bar").toBeLessThanOrEqual(bar);
  }
}

/** The parts whose content scrolls sideways: a field by its name, anything else by its markup. */
async function overflowing(dialog: Locator) {
  return dialog
    .locator("label, input, button")
    .evaluateAll((elements) =>
      elements
        .filter((element) => element.scrollWidth > element.clientWidth)
        .map((element) => element.getAttribute("name") ?? element.outerHTML),
    );
}

test("password managers may fill and save the email and the password", async ({ page }) => {
  const dialog = await openSignIn(page);
  expect(await fillHints(dialog)).toEqual(PASSWORD_STEP_HINTS);
});

test("the email field turns off autocorrect, autocapitalize, and spellcheck, and both fields are required", async ({
  page,
}) => {
  const dialog = await openSignIn(page);
  const email = dialog.getByLabel("Email");
  for (const [name, value] of [
    ["autocorrect", "off"],
    ["autocapitalize", "none"],
    ["spellcheck", "false"],
  ]) {
    await expect(email, name).toHaveAttribute(name, value);
  }
  for (const field of [email, dialog.getByLabel("Password")]) {
    await expect(field).toHaveAttribute("required");
  }
});

test("only the button says Sign in: the dialog has no heading, yet its name is still Sign in", async ({ page }) => {
  await openSignIn(page);
  const dialog = page.getByRole("dialog");
  await expect(dialog).toHaveAccessibleName("Sign in");
  await expect(dialog.getByRole("heading")).toHaveCount(0);
  await expect(page.getByText(/^sign in$/i), "one Sign in on the page").toHaveCount(1);
  await expect(dialog.getByRole("button", { name: "Sign in" })).toHaveText("Sign in");
});

test("the form says method=post, so a native submit keeps the password out of the URL", async ({ page }) => {
  const dialog = await openSignIn(page);
  await expect(dialog.locator("form")).toHaveAttribute("method", "post");
});

test("typed text in the fields has normal letter-spacing, not the label's tracking", async ({ page }) => {
  await expectNormalLetterSpacing(await openSignIn(page));
});

test("on desktop it sits in the right-hand half", async ({ page }) => {
  const dialog = await openSignIn(page);
  const { width } = page.viewportSize() ?? { width: 0 };
  const box = await dialog.boundingBox();
  expect(box?.x ?? Number.NaN, "right of the middle").toBeGreaterThanOrEqual(width / 2);
  expect((box?.x ?? Number.NaN) + (box?.width ?? 0), "inside the right edge").toBeLessThanOrEqual(width);
  const hole = await readSun(page);
  const email = await dialog.getByLabel("Email").boundingBox();
  expect(email?.x ?? 0, "right of the disk").toBeGreaterThan(hole.x + hole.r * (3.2 / 2.3));
});

test("a failing reply says sign-in is unavailable, keeps what was typed, and leaves focus where it was", async ({
  page,
}) => {
  const dialog = await openSignIn(page);
  const requests: string[] = [];
  page.on("request", (request) => requests.push(`${request.method()} ${new URL(request.url()).pathname}`));
  await fillCredentials(dialog);
  const email = dialog.getByLabel("Email");
  const password = dialog.getByLabel("Password");
  const submit = dialog.getByRole("button", { name: "Sign in" });
  await submit.click();

  await expect(dialog.getByRole("alert")).toHaveText(UNAVAILABLE);
  await expectSeen(dialog.getByRole("alert"));
  await expect(dialog.getByRole("status")).toHaveText("");
  await expect(email).toHaveValue(EMAIL);
  await expect(password).toHaveValue(PASSWORD);
  expect(await password.evaluate((input) => input.outerHTML), "the password stays out of the markup").not.toContain(
    PASSWORD,
  );
  await expect(password).not.toHaveAttribute("aria-invalid", "true");
  await expect(submit).toBeEnabled();
  await expect(submit).toBeFocused();
  for (const control of [email, password, submit]) {
    await expect(control).toHaveAccessibleDescription(UNAVAILABLE);
  }

  await dialog.getByRole("alert").evaluate((alert) => alert.setAttribute("data-old", ""));
  await password.press("Enter");
  await expect(dialog.locator("[role=alert]:not([data-old])"), "a new reply").toHaveText(UNAVAILABLE);
  await expect(password).toBeFocused();
  await expect(submit).toBeEnabled();
  await expect(page).toHaveURL("/void");
  expect(requests).toEqual(["POST /api/auth/sign-in/email", "POST /api/auth/sign-in/email"]);
});

test("while it is open, an IME Escape and the site's arrow and Enter keys do nothing, and a plain Escape closes it", async ({
  page,
}) => {
  const dialog = await openSignIn(page);
  await dialog.getByLabel("Email").dispatchEvent("keydown", { key: "Escape", isComposing: true });
  await expect(page).toHaveURL("/void");
  // Off the field: the site already ignores keys from inside a form, so only
  // keys from outside it show that the open sign-in itself blocks them.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL("/void");
  await expect(dialog.getByLabel("Email")).toBeVisible();
  expect((await readSun(page)).phase, "the hole stays formed").toBe("formed");

  await page.keyboard.press("Escape");
  await expect(page).toHaveURL("/system");
  await expect(dialog).toHaveCount(0);
  await waitForSunPhase(page, "idle");
});

test("Back reopens it and Forward closes it again, and the title follows", async ({ page }) => {
  const dialog = await openSignIn(page);
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL("/system");
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveTitle(SYSTEM_TITLE);
  await waitForSunPhase(page, "idle");

  await page.goBack();
  await waitForSunPhase(page, "formed");
  await expect(dialog.getByLabel("Email")).toBeFocused();
  await expect(page).toHaveURL("/void");
  await expect(page).toHaveTitle(SIGN_IN_TITLE);

  await page.goForward();
  await expect(page).toHaveURL("/system");
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveTitle(SYSTEM_TITLE);
});

test("Back onto /void from a section goes to the overview and reopens it, and Forward still goes back to the section", async ({
  page,
}) => {
  const dialog = await openSignIn(page);
  await tab(page, "Experience").click();
  await expect(page).toHaveURL("/experience");
  await expect(dialog).toHaveCount(0);
  await waitForArrival(page, "saturn");

  await page.goBack();
  await expect(page).toHaveURL("/void");
  await waitForSunPhase(page, "formed");
  await expect(dialog.getByLabel("Email")).toBeFocused();
  await waitForArrival(page, "overview");

  await page.goForward();
  await expect(page).toHaveURL("/experience");
  await expect(dialog).toHaveCount(0);
});

test("Escape inside a field closes it and gives focus back to the tab that had it", async ({ page }) => {
  const dialog = await openSignIn(page);
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL("/system");
  await waitForSunPhase(page, "idle");
  const experience = tab(page, "Experience");
  await experience.focus();
  await page.goBack();
  await waitForSunPhase(page, "formed");
  await expect(dialog.getByLabel("Email")).toBeFocused();
  await dialog.getByLabel("Email").fill(EMAIL);
  await page.keyboard.press("Escape");

  await expect(page).toHaveURL("/system");
  await expect(dialog).toHaveCount(0);
  await waitForSunPhase(page, "idle");
  await expect(experience).toBeFocused();
});

test("after a /void load, closing it from a field hands focus to the wordmark, not the page", async ({ page }) => {
  await page.goto("/void");
  await waitForSunPhase(page, "formed");
  const dialog = page.getByRole("dialog", { name: "Sign in" });
  await expect(dialog.getByLabel("Email")).toBeFocused();
  const wordmark = page.getByRole("button", { name: "gahyki" });
  await dialog.getByLabel("Password").focus();
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL("/system");
  await expect(wordmark).toBeFocused();

  await waitForSunPhase(page, "idle");
  await wordmark.blur();
  await page.goBack();
  await waitForSunPhase(page, "formed");
  await expect(dialog.getByLabel("Email")).toBeFocused();
  await page.goForward();
  await expect(page).toHaveURL("/system");
  await expect(dialog).toHaveCount(0);
  await expect(wordmark).toBeFocused();
});

test("a tab closes it and keeps focus on that tab, not the one that opened it", async ({ page }) => {
  const dialog = await openSignIn(page);
  await page.keyboard.press("Escape");
  await waitForSunPhase(page, "idle");
  const nav = page.getByRole("navigation", { name: "Sections" });
  await nav.getByText("Experience", { exact: true }).focus();
  await page.goBack();
  await waitForSunPhase(page, "formed");
  await expect(dialog.getByLabel("Email")).toBeFocused();
  const github = nav.getByText("GitHub", { exact: true });
  await github.click();
  await expect(page).toHaveURL("/github");
  await expect(dialog).toHaveCount(0);
  await expect(github).toBeFocused();
});

for (const close of ["Escape", "the pill"]) {
  test(`${close} during the flight back from a section hands focus to the wordmark, not the fading section`, async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openSignIn(page);
    await tab(page, "Contact").click();
    await waitForArrival(page, "sun");
    await page.locator('[data-section="sun"]').getByLabel("Name").focus();
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.goBack();
    const moving = await page.evaluate(
      (close) =>
        new Promise<boolean | undefined>((resolve, reject) => {
          // 30 s: full motion plays about 6x slow on CI (main.tsx).
          const deadline = performance.now() + 30_000;
          const tick = () => {
            const active = document.activeElement;
            if (!(active instanceof HTMLElement) || !active.matches('[role="dialog"] [name="email"]')) {
              if (performance.now() > deadline) {
                reject(new Error("Email never took focus"));
                return;
              }
              requestAnimationFrame(tick);
              return;
            }
            resolve((window as unknown as { __pose?: Pose }).__pose?.moving);
            if (close === "Escape") {
              active.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
            } else {
              const pill = [...document.querySelectorAll<HTMLElement>("[data-closer]")].find((button) =>
                button.textContent?.includes("to system"),
              );
              pill?.focus();
              pill?.click();
            }
          };
          requestAnimationFrame(tick);
        }),
      close,
    );
    await expect(page).toHaveURL("/system");
    await expect(page.getByRole("button", { name: "gahyki" })).toBeFocused();
    expect(moving, "closed before the flight landed").toBe(true);
  });
}

test("a control focused during the collapse keeps its focus as the form appears", async ({ page }) => {
  test.setTimeout(60_000); // full motion runs slow on CI
  await openSignIn(page);
  await page.keyboard.press("Escape");
  await waitForSunPhase(page, "idle");
  // Full motion: the hole forms 1.8 s or more after the click, not 0.3 s, so the focus below lands first.
  await page.emulateMedia({ reducedMotion: "no-preference" });
  // The app hears the media change by the next frame, not always before emulateMedia returns.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  await clickSun(page);
  const inertWhenFocused = await page.evaluate(() => {
    const experience = [...document.querySelectorAll<HTMLElement>("nav button")].find(
      (button) => button.textContent === "Experience",
    );
    experience?.focus();
    return document.querySelector<HTMLElement>('[role="dialog"]')?.inert;
  });
  expect(inertWhenFocused, "focused before the form showed").toBe(true);
  await waitForSunPhase(page, "formed", 45_000);

  const dialog = page.getByRole("dialog", { name: "Sign in" });
  await expect(dialog.getByLabel("Email")).toBeVisible();
  await expect(tab(page, "Experience")).toBeFocused();
});

test("the pill shows while it is open and closes it from the keyboard, handing focus to the wordmark", async ({
  page,
}) => {
  const dialog = await openSignIn(page);
  const pill = page.getByRole("button", { name: /to system/ });
  await expectSeen(pill);
  await expect(pill).toHaveAttribute("tabindex", "0");
  await expect(pill).toHaveCSS("pointer-events", "auto");
  await pill.focus();
  await page.keyboard.press("Enter");
  await waitForSunPhase(page, "idle");
  await expect(page).toHaveURL("/system");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: "gahyki" })).toBeFocused();
});

test("a click on the wordmark closes it", async ({ page }) => {
  const dialog = await openSignIn(page);
  await page.getByRole("button", { name: "gahyki" }).click();
  await expect(page).toHaveURL("/system");
  await expect(dialog).toHaveCount(0);
});

test("an aria-disabled (busy) button dims, except under forced colors, where its GrayText stays at full strength", async ({
  page,
}) => {
  const dialog = await openSignIn(page);
  const submit = dialog.getByRole("button", { name: "Sign in" });
  await expect(submit).toHaveCSS("opacity", "1");
  await submit.evaluate((button) => button.setAttribute("aria-disabled", "true"));
  await expect(submit).toHaveCSS("opacity", "0.4");
  await page.emulateMedia({ forcedColors: "active" });
  await expect(submit).toHaveCSS("opacity", "1");
  const gray = await systemColor(page, "GrayText");
  await expect(submit).toHaveCSS("color", gray);
  await expect(submit).toHaveCSS("border-top-color", gray);
  await submit.evaluate((button) => button.setAttribute("aria-disabled", "false"));
  await expect(submit).not.toHaveCSS("color", gray);
  await expect(submit).not.toHaveCSS("border-top-color", gray);
});

/** Under forced colors: the closer, the wordmark it hands focus to, and a tab all show focus. */
async function expectChromeOutlines(page: Page, closer: Locator) {
  await expectOutlineOnFocus(closer);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL("/system");
  const wordmark = page.getByRole("button", { name: "gahyki" });
  await expect(wordmark).toBeFocused();
  await expect(wordmark).toHaveCSS("outline-style", "solid");
  await expectOutlineOnFocus(
    page.getByRole("navigation", { name: "Sections" }).getByRole("button", { name: "Experience", exact: true }),
  );
}

/** The controls whose focus outline runs off the screen; each is focused in turn to measure it. */
async function outlinesOffScreen(controls: Locator) {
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

test("fields, buttons, the pill, the wordmark it hands focus to, and a tab keep a focus outline under forced colors", async ({
  page,
}) => {
  await page.emulateMedia({ forcedColors: "active" });
  const dialog = await openSignIn(page);
  await expect(dialog.getByLabel("Email")).toHaveCSS("outline-style", "solid");
  await expectOutlineOnFocus(dialog.getByLabel("Password"));
  await expectOutlineOnFocus(dialog.getByRole("button", { name: "Show password" }));
  await expectOutlineOnFocus(dialog.getByRole("button", { name: "Sign in" }));
  await expectChromeOutlines(page, page.getByRole("button", { name: /to system/ }));
});

test("Show password is a plain button over the end of the Password field, clear of its typed text: a click, Enter or Space shows or hides the password, focus stays on it, and nothing is sent", async ({
  page,
}) => {
  const dialog = await openSignIn(page);
  const sent: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/api/auth")) {
      sent.push(request.url());
    }
  });
  await fillCredentials(dialog);
  const password = dialog.getByLabel("Password");
  const show = dialog.getByRole("button", { name: "Show password" });
  await expect(show).toHaveAttribute("type", "button");
  await expect(show).toHaveAttribute("aria-controls", (await password.getAttribute("id")) ?? "");
  await expect(show.locator("svg")).toBeVisible();
  const [field, button] = [await password.boundingBox(), await show.boundingBox()];
  expect(button?.x ?? 0, "over the field's right end").toBeGreaterThan((field?.x ?? 0) + (field?.width ?? 0) / 2);
  expect((button?.x ?? 0) + (button?.width ?? 0)).toBeCloseTo((field?.x ?? 0) + (field?.width ?? 0), 1);
  const room = await password.evaluate((input) => Number.parseFloat(getComputedStyle(input).paddingRight));
  expect(room, "the typed text stops short of it").toBeGreaterThanOrEqual(button?.width ?? Number.POSITIVE_INFINITY);
  await expectPasswordShown(dialog, "Password", false);

  await show.click();
  await expectPasswordShown(dialog, "Password", true);
  await expect(show).toBeFocused();
  await page.keyboard.press("Enter");
  await expectPasswordShown(dialog, "Password", false);
  await expect(show).toBeFocused();
  await page.keyboard.press("Space");
  await expectPasswordShown(dialog, "Password", true);
  await expect(show).toBeFocused();
  await expect(password).toHaveValue(PASSWORD);
  await expect(dialog.getByRole("status")).toHaveText("");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  expect(sent, "nothing sent").toEqual([]);
});

test("Tab goes Email, Password, Show password, Sign in, and Shift+Tab back; Show password draws a ring from the keyboard", async ({
  page,
}) => {
  const dialog = await openSignIn(page);
  const show = dialog.getByRole("button", { name: "Show password" });
  const order = [dialog.getByLabel("Email"), dialog.getByLabel("Password"), show, dialog.getByRole("button", { name: "Sign in" })];
  await expect(show).toHaveCSS("box-shadow", "none");
  for (const control of order.slice(1)) {
    await page.keyboard.press("Tab");
    await expect(control).toBeFocused();
  }
  for (const control of order.slice(0, -1).reverse()) {
    await page.keyboard.press("Shift+Tab");
    await expect(control).toBeFocused();
  }
  await dialog.getByLabel("Password").press("Tab");
  await expect(show).toBeFocused();
  await expect(show).not.toHaveCSS("box-shadow", "none");
});

test("shown, the password keeps its value, caret, name and fill hints, turns off spellcheck, autocorrect and autocapitalize, stays out of the markup, and the eye is struck through", async ({
  page,
}) => {
  const dialog = await openSignIn(page);
  const password = dialog.getByLabel("Password");
  const show = dialog.getByRole("button", { name: "Show password" });
  await password.fill(PASSWORD);
  await password.evaluate((input: HTMLInputElement) => input.setSelectionRange(3, 7));
  const strokes = show.locator("svg path");
  await expect(strokes, "an open eye").toHaveCount(1);

  await show.click();
  await expect(password).toHaveAttribute("type", "text");
  await expect(password).toHaveValue(PASSWORD);
  expect(await selection(password), "the caret").toEqual([3, 7]);
  const [form, email, field] = PASSWORD_STEP_HINTS;
  expect(await fillHints(dialog)).toEqual([form, email, { ...field, type: "text" }]);
  for (const [name, value] of [
    ["spellcheck", "false"],
    ["autocorrect", "off"],
    ["autocapitalize", "none"],
  ]) {
    await expect(password, name).toHaveAttribute(name, value);
  }
  expect(await page.content(), "the password stays out of the markup").not.toContain(PASSWORD);
  await expect(strokes, "struck through").toHaveCount(2);

  await show.click();
  await expect(password).toHaveAttribute("type", "password");
  expect(await selection(password)).toEqual([3, 7]);
  expect(await fillHints(dialog)).toEqual(PASSWORD_STEP_HINTS);
  await expect(strokes).toHaveCount(1);
  await show.click();
  await password.focus();
  await page.keyboard.type("X");
  await expect(password, "typing goes on at the caret").toHaveValue(`${PASSWORD.slice(0, 3)}X${PASSWORD.slice(7)}`);
});

test("a send hides the password again, from Sign in, Enter in a field or a script, before the request is made, and the reply's error still describes it", async ({
  page,
}) => {
  const dialog = await openSignIn(page);
  const password = dialog.getByLabel("Password");
  const sent: unknown[] = [];
  await page.route("**/api/auth/sign-in/email", async (route) => {
    sent.push(route.request().postDataJSON());
    await route.fulfill({ status: 503, json: { error: "Sign-in is not configured." } });
  });
  // The field's type as fetch is called for each sign-in.
  await page.evaluate(() => {
    const send = window.fetch;
    const types: unknown[] = [];
    Object.assign(window, { typesAtSend: types });
    window.fetch = (input, init) => {
      if (String(input).startsWith("/api/auth/sign-in/")) {
        types.push(document.querySelector<HTMLInputElement>("input[name=password]")?.type);
      }
      return send(input, init);
    };
  });
  await fillCredentials(dialog);
  const show = dialog.getByRole("button", { name: "Show password" });
  const newReply = () => dialog.locator("[role=alert]:not([data-old])");
  await show.click();
  await dialog.getByRole("button", { name: "Sign in" }).click();
  await expect(dialog.getByRole("alert")).toHaveText(UNAVAILABLE);
  await expectPasswordShown(dialog, "Password", false);
  await expect(password).toHaveAccessibleDescription(UNAVAILABLE);

  await show.click();
  await dialog.getByRole("alert").evaluate((alert) => alert.setAttribute("data-old", ""));
  await password.press("Enter");
  await expect(newReply(), "a new reply").toHaveText(UNAVAILABLE);
  await expectPasswordShown(dialog, "Password", false);
  await expect(password).toHaveValue(PASSWORD);
  await expect(password).toBeFocused();

  // From a script, as a password manager may send it, no microtasks run between the form's listeners.
  await show.click();
  await dialog.getByRole("alert").evaluate((alert) => alert.setAttribute("data-old", ""));
  await password.evaluate((input: HTMLInputElement) => input.form?.requestSubmit());
  await expect(newReply(), "a new reply").toHaveText(UNAVAILABLE);
  await expectPasswordShown(dialog, "Password", false);
  const credentials = { email: EMAIL, password: PASSWORD };
  expect(sent).toEqual([credentials, credentials, credentials]);
  expect(await page.evaluate(() => (window as unknown as { typesAtSend: unknown[] }).typesAtSend)).toEqual([
    "password",
    "password",
    "password",
  ]);
});

test("closing takes the shown password off the page, and Back reopens the sign-in with it hidden", async ({ page }) => {
  const dialog = await openSignIn(page);
  await fillCredentials(dialog);
  await dialog.getByRole("button", { name: "Show password" }).click();
  await expectPasswordShown(dialog, "Password", true);
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL("/system");
  await expect(dialog).toHaveCount(0);
  await waitForSunPhase(page, "idle");

  await page.goBack();
  await waitForSunPhase(page, "formed");
  await expect(dialog.getByLabel("Email")).toBeFocused();
  await expectPasswordShown(dialog, "Password", false);
});

test("the shown password is kept nowhere: storage, the URL and history don't change, the page going away hides it, and a reload starts hidden", async ({
  page,
}) => {
  const dialog = await openSignIn(page);
  const kept = () =>
    page.evaluate(() =>
      JSON.stringify([location.href, history.length, history.state, { ...localStorage }, { ...sessionStorage }, document.cookie]),
    );
  await fillCredentials(dialog);
  const before = await kept();
  const show = dialog.getByRole("button", { name: "Show password" });
  await show.click();
  await expectPasswordShown(dialog, "Password", true);
  expect(await kept()).toBe(before);

  // As when the browser leaves the page or puts it in its back/forward cache, before it saves the form:
  // hidden by the time the event returns, not in a later task that may never run.
  const typeAfterPagehide = await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    return document.querySelector<HTMLInputElement>("input[name=password]")?.type;
  });
  expect(typeAfterPagehide).toBe("password");
  await expectPasswordShown(dialog, "Password", false);
  await show.click();
  await page.reload();
  await waitForSunPhase(page, "formed");
  await expect(dialog.getByLabel("Email")).toBeFocused();
  await expectPasswordShown(dialog, "Password", false);
  await expect(dialog.getByLabel("Password")).toHaveValue("");
});

test("a shown password hides when the page is hidden, as when another tab or app comes to the front, and stays hidden back in view", async ({
  page,
}) => {
  const dialog = await openSignIn(page);
  await fillCredentials(dialog);
  await dialog.getByRole("button", { name: "Show password" }).click();
  // The field's type as the page's visibility changes to `state`, read as the event returns.
  const typeOnChange = (state: DocumentVisibilityState) =>
    page.evaluate((state) => {
      Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
      document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
      return document.querySelector<HTMLInputElement>("input[name=password]")?.type;
    }, state);
  expect(await typeOnChange("visible"), "still in view").toBe("text");
  expect(await typeOnChange("hidden"), "hidden").toBe("password");
  expect(await typeOnChange("visible"), "back in view").toBe("password");
  await expectPasswordShown(dialog, "Password", false);
});

test("under forced colors, Show password draws its focus outline inside the field and its eye on a backplate", async ({
  page,
}) => {
  await page.emulateMedia({ forcedColors: "active" });
  const dialog = await openSignIn(page);
  const show = dialog.getByRole("button", { name: "Show password" });
  await expectOutlineOnFocus(show);
  await expect(show).toHaveCSS("outline-offset", "-2px");
  await expect(show).toHaveCSS("background-color", await systemColor(page, "ButtonFace"));
  await page.emulateMedia({ forcedColors: "none" });
  await expect(show).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
});

test("Edge's own show button is hidden, so the Password field has one", async ({ page }) => {
  const dialog = await openSignIn(page);
  // Chromium drops ::-ms-reveal rules, so this reads the stylesheets' text.
  const hidden = await dialog.getByLabel("Password").evaluate(async (input) => {
    const links = [...document.querySelectorAll<HTMLLinkElement>("link[rel=stylesheet]")];
    const css = [
      ...[...document.querySelectorAll("style")].map((style) => style.textContent ?? ""),
      ...(await Promise.all(links.map(async (link) => (await fetch(link.href)).text()))),
    ].join("\n");
    return [...input.classList].some((name) => {
      const at = css.indexOf(`.${CSS.escape(name)}::-ms-reveal`);
      return at >= 0 && /^[^{]*\{\s*display:\s*none/.test(css.slice(at));
    });
  });
  expect(hidden, "a rule hides its ::-ms-reveal").toBe(true);
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("the sign-in sits across the bottom, under the black hole, with 16px fields and 44px+ targets, error line included, and typed text has normal letter-spacing", async ({
    page,
  }) => {
    const dialog = await openSignIn(page, { tap: true });
    await expectNormalLetterSpacing(dialog);
    await expectStacked(page, dialog);
    const bar = await tabBarTop(page);
    const expectPhoneSized = async () => {
      await expectTouchSized(dialog);
      await expect(dialog.getByRole("button")).toHaveText(["Show password", "Sign in"]);
      for (const button of await dialog.getByRole("button").all()) {
        expect(await bottomOf(button), "the buttons are clear of the tab bar").toBeLessThanOrEqual(bar);
      }
    };
    await expectPhoneSized();

    await fillCredentials(dialog);
    await dialog.getByRole("button", { name: "Sign in" }).tap();
    await expect(dialog.getByRole("alert")).toHaveText(UNAVAILABLE);
    await expectPhoneSized();
    await expect
      .poll(() => bottomOf(dialog.getByRole("alert")), "the error line is clear of the tab bar")
      .toBeLessThanOrEqual(bar);
  });

  test("the back button shows, and a tap on it closes the sign-in", async ({ page }) => {
    const dialog = await openSignIn(page, { tap: true });
    const back = page.getByRole("button", { name: "Back to the solar system" });
    await expectSeen(back);
    await back.tap({ timeout: 5_000 });
    await expect(page).toHaveURL("/system");
    await expect(dialog).toHaveCount(0);
  });

  test("the back button, the wordmark it hands focus to, and a tab keep a focus outline under forced colors, and no tab's outline runs off the screen", async ({
    page,
  }) => {
    await page.emulateMedia({ forcedColors: "active" });
    await openSignIn(page, { tap: true });
    await expectChromeOutlines(page, page.getByRole("button", { name: "Back to the solar system" }));
    expect(await outlinesOffScreen(page.getByRole("navigation", { name: "Sections" }).getByRole("button"))).toEqual([]);
  });

  /** Opens the sign-in, leaves it for a section, and opens that section's "more" sheet. */
  async function openSignInThenSheet(page: Page) {
    const dialog = await openSignIn(page, { tap: true });
    await page.getByRole("navigation", { name: "Sections" }).getByRole("button", { name: "Experience", exact: true }).click();
    await waitForArrival(page, "saturn");
    await page.locator('[data-section="saturn"]').getByRole("button", { name: /^all \d+ entries/i }).click();
    await expect(page.getByRole("dialog", { name: "Experience" }).getByRole("button", { name: "Close" })).toBeFocused();
    return dialog;
  }

  test("going Back onto it from a section's open sheet focuses Email", async ({ page }) => {
    const dialog = await openSignInThenSheet(page);
    await page.goBack();
    await expect(page).toHaveURL("/void");
    await waitForSunPhase(page, "formed");
    await expect(dialog.getByLabel("Email")).toBeFocused();
  });

  test("going Back onto it from a section's open sheet, then closing it before the hole forms, while that sheet is still closing, hands focus to the wordmark, not into the sheet", async ({
    page,
  }) => {
    await page.clock.install();
    await openSignInThenSheet(page);
    // Paused, the sheet's close timer never fires, so it stays in the page.
    // pauseAt throws once the page clock passes its time; a minute ahead leaves room for a slow runner.
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 60_000));
    await page.goBack();
    await expect(page).toHaveURL("/void");
    await expect(page.locator("[data-sheet]")).toHaveCount(1);
    // Nor can the hole form, so the form stays inert and focus stays on the sheet's opener in the section.
    const form = page.locator('[role="dialog"]:has([name="email"])');
    expect(await form.evaluate((element) => (element as HTMLElement).inert), "the form is inert").toBe(true);
    await expect(page.locator('[data-section="saturn"]').getByRole("button", { name: /^all \d+ entries/i })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page).toHaveURL("/system");
    await expect(page.getByRole("button", { name: "gahyki" })).toBeFocused();
  });
});

test.describe("phone on its side", () => {
  test.use({ viewport: { width: 844, height: 390 }, isMobile: true, hasTouch: true });

  test("the sign-in fits beside the black hole, error line included", async ({ page }) => {
    const dialog = await openSignIn(page, { tap: true });
    const hole = await readSun(page);
    await fillCredentials(dialog);
    await dialog.getByRole("button", { name: "Sign in" }).tap();
    await expect(dialog.getByRole("alert")).toHaveText(UNAVAILABLE);

    const bar = await tabBarTop(page);
    const back = await page.getByRole("button", { name: "Back to the solar system" }).boundingBox();
    expect(back).toBeTruthy();
    const parts = await dialog
      .locator("label, input, button, [role=alert]")
      .evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().toJSON()));
    expect(parts.length).toBe(7);
    for (const part of parts as DOMRect[]) {
      expect(part.top, "below the top edge").toBeGreaterThanOrEqual(0);
      expect(part.bottom, "above the tab bar").toBeLessThanOrEqual(bar);
      expect(part.right, "left of the back button").toBeLessThanOrEqual(back?.x ?? 0);
      expect(part.left, "right of the disk").toBeGreaterThan(hole.x + hole.r * (3.2 / 2.3));
    }
  });

  test("on a shorter screen focus and the error line stay above the tab bar, and a drag scrolls back up", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 667, height: 320 });
    const dialog = await openSignIn(page, { tap: true });
    expect(await formTop(dialog), "the top is on screen").toBeGreaterThanOrEqual(0);

    const bar = await tabBarTop(page);
    await expectTabbedAboveBar(page, dialog, bar);

    await fillCredentials(dialog);
    await dialog.getByRole("button", { name: "Sign in" }).tap();
    const alert = dialog.getByRole("alert");
    await expect(alert).toHaveText(UNAVAILABLE);
    await expect.poll(() => bottomOf(alert), "the error line is above the tab bar").toBeLessThanOrEqual(bar);
    expect(await scrolledBy(dialog), "the error line scrolled the sign-in").toBeGreaterThan(0);

    const cdp = await page.context().newCDPSession(page);
    const from = (await alert.boundingBox()) ?? { x: 0, y: 0, height: 0 };
    const x = from.x + 10;
    const y = from.y + from.height / 2;
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    for (let step = 1; step <= 12; step += 1) {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x, y: y + step * 12 }],
      });
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect.poll(() => scrolledBy(dialog), "scrolled back to the top").toBe(0);
  });

  test("at 568x320, the smallest phone on its side, the sign-in still sits in the right-hand column, beside the black hole; narrower, it stacks", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 568, height: 320 });
    const dialog = await openSignIn(page, { tap: true });
    const hole = await readSun(page);
    expect(hole.x, "left of center").toBeLessThan(568 * 0.4);
    expect(Math.abs(hole.y - 160), "mid-height").toBeLessThan(2);
    const box = await dialog.boundingBox();
    expect(box?.width ?? Number.NaN, "a column, not the full width").toBeLessThan(568 * 0.5);
    expect(box?.x ?? Number.NaN, "on the right").toBeGreaterThanOrEqual(568 * 0.5);
    const email = await dialog.getByLabel("Email").boundingBox();
    expect(email?.x ?? 0, "right of the disk").toBeGreaterThan(hole.x + hole.r * (3.2 / 2.3));
    expect(await overflowing(dialog)).toEqual([]);

    await page.setViewportSize({ width: 455, height: 256 });
    await expectStacked(page, dialog);
  });

  // The typed-fit checks below depend on the test browser's font; this one doesn't.
  test("the column pads 16px on the left and its fields 12px a side, the password's right side all the show button's, and typed text has normal letter-spacing", async ({
    page,
  }) => {
    const dialog = await openSignIn(page, { tap: true });
    await expectNormalLetterSpacing(dialog);
    await expect(dialog).toHaveCSS("padding-left", "16px");
    const fields = await dialog.locator("input").all();
    expect(fields.length).toBe(2);
    for (const field of fields) {
      await expect(field).toHaveCSS("padding-left", "12px");
    }
    await expect(dialog.getByLabel("Email")).toHaveCSS("padding-right", "12px");
    await expect(dialog.getByLabel("Password")).toHaveCSS("padding-right", "44px");
    await expect(dialog.getByRole("button", { name: "Show password" })).toHaveCSS("width", "44px");
  });

  for (const viewport of [
    { width: 640, height: 360 },
    { width: 667, height: 375 },
    { width: 740, height: 360 },
    { width: 812, height: 375 },
  ]) {
    test(`at ${viewport.width}x${viewport.height} the form stays right of the black hole's disk, and a 19-character email and the password fit their fields once typed`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const dialog = await openSignIn(page, { tap: true });
      const hole = await readSun(page);
      const lefts = await dialog
        .locator("label, input, button")
        .evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().left));
      expect(lefts.length).toBe(6);
      expect(Math.min(...lefts), "right of the disk").toBeGreaterThan(hole.x + hole.r * (3.2 / 2.3));
      await fillCredentials(dialog, LONGER_EMAIL);
      expect(await overflowing(dialog)).toEqual([]);
    });
  }

  // At 568x320 the Email field's text box is 147px wide (the column is 46% of the screen, and
  // its right 72px stay clear of the back button), and the password's 115px, the rest under the
  // show button. The 19-character email needs about 178px in the test browser's font, so it
  // scrolls. 16 hidden characters fit 115px in some fonts, so the password here has 32, which
  // scroll in each font tried. This goes red if anything else scrolls, or once the email fits.
  test("at 568x320 a 19-character email and a 32-character password both scroll in their fields once typed", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 568, height: 320 });
    const dialog = await openSignIn(page, { tap: true });
    await dialog.getByLabel("Email").fill(LONGER_EMAIL);
    await dialog.getByLabel("Password").fill(PASSWORD.repeat(2));
    expect(await overflowing(dialog)).toEqual(["email", "password"]);
  });
});

test.describe("a short, narrow window, like a desktop zoomed to 300-400%", () => {
  for (const viewport of [
    { width: 320, height: 256 },
    { width: 455, height: 256 },
  ]) {
    test.describe(`${viewport.width}x${viewport.height}`, () => {
      test.use({ viewport });

      test("stacks the sign-in under the black hole, fits every field, keeps focus and the error line above the tab bar, and a wheel scrolls back up", async ({
        page,
      }) => {
        const dialog = await openSignIn(page);
        await expectStacked(page, dialog);
        // Scrolled to the top, the fields start where the black hole's disk ends, give or take a pixel.
        const email = dialog.getByLabel("Email");
        await expect
          .poll(async () => {
            const hole = await readSun(page);
            return ((await email.boundingBox())?.y ?? Number.NaN) - (hole.y + hole.r * (3.2 / 2.3));
          }, "the Email field below the disk")
          .toBeGreaterThan(-1);
        const bar = await tabBarTop(page);
        await expectTabbedAboveBar(page, dialog, bar);
        await fillCredentials(dialog);
        expect(await overflowing(dialog)).toEqual([]);

        await dialog.getByRole("button", { name: "Sign in" }).click();
        const alert = dialog.getByRole("alert");
        await expect(alert).toHaveText(UNAVAILABLE);
        await expect.poll(() => bottomOf(alert), "the error line is above the tab bar").toBeLessThanOrEqual(bar);
        expect(await overflowing(dialog)).toEqual([]);

        expect(await formTop(dialog), "the error line pushed the top off screen").toBeLessThan(0);
        const from = (await alert.boundingBox()) ?? { x: 0, y: 0 };
        await page.mouse.move(from.x + 10, from.y + 2);
        await expect
          .poll(async () => {
            await page.mouse.wheel(0, -40);
            return formTop(dialog);
          }, "a wheel scrolls back to the top")
          .toBeGreaterThanOrEqual(0);
      });
    });
  }
});
