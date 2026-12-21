import { expect, type Locator, type Page, type Route } from "@playwright/test";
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
  readSun,
  selection,
  tab,
  tabBarTop,
  waitForArrival,
  waitForSunPhase,
} from "../helpers";

const EMAIL = "owner@example.com";
const PASSWORD = "correct horse 42";
const CODE_ACCEPTED = "The code was accepted, but sign-in couldn't be confirmed. Reload to check.";
const CODE_SHAPE = "Enter the 6-digit code, or a backup code with its hyphen.";
const TOTP = "/api/auth/two-factor/verify-totp";
const BACKUP = "/api/auth/two-factor/verify-backup-code";

type Reply = { status: number; json?: unknown; headers?: Record<string, string> };
type Sent = { method: string; path: string; type: string | undefined; body: unknown };

/** Better Auth's error body. */
const refused = (status: number, code: string): Reply => ({ status, json: { message: "Refused.", code } });

/** As /api/me sends it, with a name the owner set and the app host's menu, neither of which any page here shows. */
const OWNER: Reply = {
  status: 200,
  json: {
    email: EMAIL,
    role: "owner",
    firstName: "Ada",
    lastName: "Lovelace",
    menu: [{ href: "https://archive.gahyki.com/api/auth/sign-in", label: "Archive", description: "A small drive for your files." }],
  },
};
const RATE_LIMITED = { message: "Too many requests. Please try again later." };

/** /api/me's refusals, what each says after a code, and how many times it is asked then. */
const ME_REFUSALS: [Reply, string, number][] = [
  [{ status: 401, json: { error: "Sign in to continue.", code: "signed_out" } }, "Sign-in didn't stick. Allow cookies and try again.", 1],
  [{ status: 403, json: { error: "Two-factor sign-in is required.", code: "two_factor_required" } }, "Two-factor sign-in isn't set up for this account.", 1],
  [{ status: 403, json: { error: "This account is not allowed here.", code: "not_allowed" } }, "This account is not allowed here.", 1],
  [{ status: 503, json: { error: "Sign-in is not configured.", code: "not_configured" } }, CODE_ACCEPTED, 2],
  [{ status: 503, json: { error: "Sign-in is temporarily unavailable.", code: "unavailable" } }, CODE_ACCEPTED, 2],
];

const fulfill = (route: Route, reply: Reply) =>
  route.fulfill({ status: reply.status, headers: reply.headers, json: reply.json });

/**
 * Stubs /api/me and /api/auth/* with the current reply per path, which a test
 * may change at any point (StrictMode sends a second, aborted GET /api/me in
 * dev, so a queue would drift), and records what reaches /api/auth.
 */
async function stubAuth(page: Page, overrides: Record<string, Reply> = {}) {
  const replies: Record<string, Reply> = {
    "/api/me": ME_REFUSALS[0][0],
    "/api/auth/sign-in/email": { status: 200, json: { twoFactorRedirect: true, twoFactorMethods: ["totp"] } },
    [TOTP]: { status: 200, json: { token: "session-token", user: { email: EMAIL } } },
    [BACKUP]: { status: 200, json: { token: "session-token", user: { email: EMAIL } } },
    "/api/auth/sign-out": { status: 200, json: { success: true } },
    ...overrides,
  };
  const sent: Sent[] = [];
  // For each GET /api/me, how many /api/auth requests came before it.
  const meAfter: number[] = [];
  await page.route("**/api/me", (route) => {
    meAfter.push(sent.length);
    return fulfill(route, replies["/api/me"]);
  });
  await page.route("**/api/auth/**", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    sent.push({ method: request.method(), path, type: request.headers()["content-type"], body: request.postDataJSON() });
    return fulfill(route, replies[path] ?? { status: 404, json: { error: "Not found." } });
  });
  return { replies, sent, meAfter };
}

/** Holds every request to `url` until `release()`, then answers `reply`; `answered()` settles once each is answered or dropped. */
async function hold(page: Page, url: string, reply: Reply) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const answers: Promise<void>[] = [];
  await page.route(url, (route) => {
    // An aborted request can't be answered.
    const answer = held.then(() => fulfill(route, reply)).catch(() => {});
    answers.push(answer);
    return answer;
  });
  return { release, answered: () => Promise.all(answers) };
}

async function openSignIn(page: Page) {
  await page.goto("/sign-in");
  await waitForSunPhase(page, "formed");
  return page.getByRole("dialog", { name: "Sign in" });
}

async function submitPassword(dialog: Locator) {
  await dialog.getByLabel("Email").fill(EMAIL);
  await dialog.getByLabel("Password").fill(PASSWORD);
  await dialog.getByRole("button", { name: "Sign in" }).click();
}

async function toCodeStep(dialog: Locator) {
  await submitPassword(dialog);
  await expect(dialog.getByLabel("Code")).toBeFocused();
}

async function submitCode(dialog: Locator, code: string) {
  await dialog.getByLabel("Code").fill(code);
  await dialog.getByRole("button", { name: "Verify" }).click();
}

/** The status's height on screen: 0 while what it says is for screen readers only. */
const statusHeight = (dialog: Locator) =>
  dialog.getByRole("status").evaluate((element) => element.getBoundingClientRect().height);

/** Waits 200 ms past a reply, so the form has had its chance to change or take focus. */
const settle = (page: Page) => page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 200)));

const paths = (sent: Sent[]) => sent.map((request) => `${request.method} ${request.path}`);

/** The parts of the dialog whose content runs past their box. */
async function overflowing(dialog: Locator) {
  return dialog
    .locator("*")
    .evaluateAll((elements) =>
      elements.filter((element) => element.scrollWidth > element.clientWidth).map((element) => element.outerHTML),
    );
}

const SIGN_OUT_LOOK = "signed in at load, Sign out posts {} and brings the form back in the same column and style, saying so";

/** Signed in at load, then Sign out: run at the form's three looks (desktop, phone, sideways), as the signed-in view copies them by hand. */
async function signOutKeepsTheLook(page: Page) {
  const api = await stubAuth(page, { "/api/me": OWNER });
  const dialog = await openSignIn(page);
  const signOut = dialog.getByRole("button", { name: "Sign out" });
  await expect(signOut).toBeFocused();
  const looks = (text: Locator) =>
    text.evaluate((element) => {
      const style = getComputedStyle(element);
      const { left, right } = element.getBoundingClientRect();
      return [style.fontSize, style.fontWeight, style.letterSpacing, style.textTransform, style.color, left, right];
    });
  const signedIn = await looks(dialog.getByText("Signed in", { exact: true }));
  const email = await looks(dialog.getByText(EMAIL, { exact: true }));

  await signOut.click();
  await expect(dialog.getByLabel("Email")).toBeFocused();
  await expect(dialog.getByRole("status")).toHaveText("Signed out.");
  expect(await statusHeight(dialog), "seen").toBeGreaterThan(0);
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(dialog.getByText("Signed in", { exact: true })).toHaveCount(0);
  expect(await looks(dialog.locator("label").first()), "like the Email label, in its column").toEqual(signedIn);
  expect(await looks(dialog.getByLabel("Email")), "the email like a field's typed text").toEqual(email);
  expect(api.sent).toEqual([{ method: "POST", path: "/api/auth/sign-out", type: "application/json", body: {} }]);
}

test("a wrong password says so, keeps the email, and selects the password", async ({ page }) => {
  const api = await stubAuth(page, { "/api/auth/sign-in/email": refused(401, "INVALID_EMAIL_OR_PASSWORD") });
  const dialog = await openSignIn(page);
  await submitPassword(dialog);

  await expect(dialog.getByRole("alert")).toHaveText("Wrong email or password.");
  const password = dialog.getByLabel("Password");
  await expect(password).toHaveAttribute("aria-invalid", "true");
  await expect(password).toBeFocused();
  await expect(password).toHaveValue(PASSWORD);
  expect(await selection(password), "the password is selected").toEqual([0, PASSWORD.length]);
  await expect(dialog.getByLabel("Email")).toHaveValue(EMAIL);
  await expect(dialog.getByLabel("Email")).not.toHaveAttribute("aria-invalid", "true");
  await expect(dialog.getByRole("status")).toHaveText("");
  expect(api.sent).toEqual([
    {
      method: "POST",
      path: "/api/auth/sign-in/email",
      type: "application/json",
      body: { email: EMAIL, password: PASSWORD },
    },
  ]);
});

test("a wrong password sent while shown comes back hidden, marked, described, focused and selected, and showing it again keeps all that", async ({
  page,
}) => {
  await stubAuth(page, { "/api/auth/sign-in/email": refused(401, "INVALID_EMAIL_OR_PASSWORD") });
  const dialog = await openSignIn(page);
  const password = dialog.getByLabel("Password");
  await dialog.getByLabel("Email").fill(EMAIL);
  await password.fill(PASSWORD);
  await dialog.getByRole("button", { name: "Show password" }).click();
  await dialog.getByRole("button", { name: "Sign in" }).click();

  await expect(dialog.getByRole("alert")).toHaveText("Wrong email or password.");
  await expectPasswordShown(dialog, "Password", false);
  await expect(password).toHaveAttribute("aria-invalid", "true");
  await expect(password).toHaveAccessibleDescription("Wrong email or password.");
  await expect(password).toBeFocused();
  expect(await selection(password), "the password is selected").toEqual([0, PASSWORD.length]);

  await dialog.getByRole("button", { name: "Show password" }).click();
  await expectPasswordShown(dialog, "Password", true);
  await expect(password).toHaveAttribute("aria-invalid", "true");
  await expect(password).toHaveAccessibleDescription("Wrong email or password.");
  expect(await selection(password)).toEqual([0, PASSWORD.length]);
});

test("a password that needs a code shows the code step: one empty, focused Code field that says what to enter, and Verify", async ({ page }) => {
  await stubAuth(page);
  const dialog = await openSignIn(page);
  await submitPassword(dialog);

  const code = dialog.getByLabel("Code");
  await expect(code).toBeFocused();
  await expect(code, "a fresh field, not the password step's").toHaveValue("");
  await expect(dialog.getByLabel("Email")).toHaveCount(0);
  await expect(dialog.getByLabel("Password")).toHaveCount(0);
  await expect(dialog.getByRole("button")).toHaveText(["Verify"]);
  await expect(dialog.locator("input")).toHaveCount(1);
  for (const [name, value] of [
    ["name", "code"],
    ["type", "text"],
    ["autocomplete", "one-time-code"],
    ["autocapitalize", "none"],
    ["autocorrect", "off"],
    ["spellcheck", "false"],
  ]) {
    await expect(code, name).toHaveAttribute(name, value);
  }
  await expect(code).toHaveAttribute("required");
  // Backup codes have letters, and a length cap would cut a paste with a leading space.
  for (const name of ["inputmode", "maxlength", "pattern"]) {
    await expect(code, name).not.toHaveAttribute(name);
  }
  await expect(dialog.locator("form")).toHaveAttribute("method", "post");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(dialog.getByRole("status")).toHaveText("");
  await expect(code, "the field says what to enter").toHaveAccessibleDescription(CODE_SHAPE);
  await expect(dialog.getByText(CODE_SHAPE), "heard, not seen").toBeHidden();
  await expect(dialog.getByRole("button", { name: "Verify" })).toHaveAccessibleDescription("");
});

test("a wrong code says so, in the alert and to the Code field and Verify, and selects it, still at the code step", async ({ page }) => {
  const api = await stubAuth(page, { [TOTP]: refused(401, "INVALID_CODE") });
  const dialog = await openSignIn(page);
  await toCodeStep(dialog);
  await submitCode(dialog, "123456");

  await expect(dialog.getByRole("alert")).toHaveText("Wrong code, or one already used: wait for the next code.");
  const code = dialog.getByLabel("Code");
  await expect(code).toHaveAttribute("aria-invalid", "true");
  await expect(code).toBeFocused();
  expect(await selection(code), "the code is selected").toEqual([0, 6]);
  await expect(code).toHaveAccessibleDescription(`Wrong code, or one already used: wait for the next code. ${CODE_SHAPE}`);
  await expect(dialog.getByRole("button")).toHaveText(["Verify"]);
  await expect(dialog.getByRole("button", { name: "Verify" })).toHaveAccessibleDescription("Wrong code, or one already used: wait for the next code.");
  expect(api.sent.at(-1)).toEqual({ method: "POST", path: TOTP, type: "application/json", body: { code: "123456" } });
});

test("a code step that ended, ran out of tries, or is locked goes back to the password step, keeping the email", async ({
  page,
}) => {
  const api = await stubAuth(page);
  const dialog = await openSignIn(page);
  for (const [reply, message] of [
    [refused(401, "INVALID_TWO_FACTOR_COOKIE"), "That sign-in ended. Allow cookies if they're off, and sign in again."],
    [refused(400, "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE"), "Too many wrong codes. Sign in again."],
    // No X-Retry-After, and it outlasts the code step.
    [refused(429, "ACCOUNT_TEMPORARILY_LOCKED"), "Too many wrong codes. Sign-in is locked for up to 15 minutes."],
  ] as const) {
    api.replies[TOTP] = reply;
    await toCodeStep(dialog);
    await submitCode(dialog, "123456");

    await expect(dialog.getByRole("alert"), message).toHaveText(message);
    await expect(dialog.getByLabel("Code")).toHaveCount(0);
    await expect(dialog.getByLabel("Email")).toHaveValue(EMAIL);
    const password = dialog.getByLabel("Password");
    await expect(password).toHaveValue("");
    await expect(password).toBeFocused();
  }
});

test("a backup code goes to verify-backup-code exactly as typed, and signs in; a malformed one sends nothing", async ({
  page,
}) => {
  const api = await stubAuth(page, { [BACKUP]: refused(401, "INVALID_BACKUP_CODE") });
  const dialog = await openSignIn(page);
  await toCodeStep(dialog);
  const before = api.sent.length;
  const alert = dialog.getByRole("alert");
  const code = dialog.getByLabel("Code");

  await submitCode(dialog, "abcde12345");
  await expect(alert).toHaveText(CODE_SHAPE);
  await expect(code).toHaveAttribute("aria-invalid", "true");
  await expect(code, "the hint once").toHaveAccessibleDescription(CODE_SHAPE);
  expect(api.sent.length, "nothing sent").toBe(before);

  await submitCode(dialog, "AbCdE-00000");
  await expect(alert).toHaveText("Wrong code, or one already used.");

  api.replies[BACKUP] = { status: 200, json: { token: "session-token", user: { email: EMAIL } } };
  api.replies["/api/me"] = OWNER;
  await submitCode(dialog, "AbCdE-12345");
  await expect(dialog.getByText("Signed in", { exact: true })).toBeVisible();
  expect(api.sent.slice(before)).toEqual([
    { method: "POST", path: BACKUP, type: "application/json", body: { code: "AbCdE-00000" } },
    { method: "POST", path: BACKUP, type: "application/json", body: { code: "AbCdE-12345" } },
  ]);
  expect(paths(api.sent)).not.toContain(`POST ${TOTP}`);
});

test("too many tries says how long to wait, from X-Retry-After, or later without it, keeping what was typed and focus on Sign in", async ({
  page,
}) => {
  const api = await stubAuth(page);
  const dialog = await openSignIn(page);
  for (const [headers, message] of [
    [{ "X-Retry-After": "7" }, "Too many tries. Try again in 7 seconds."],
    [undefined, "Too many tries. Try again later."],
  ] as const) {
    api.replies["/api/auth/sign-in/email"] = { status: 429, json: RATE_LIMITED, headers };
    await submitPassword(dialog);

    await expect(dialog.getByRole("alert"), message).toHaveText(message);
    await expect(dialog.getByLabel("Email")).toHaveValue(EMAIL);
    await expect(dialog.getByLabel("Password")).toHaveValue(PASSWORD);
    await expect(dialog.getByRole("button", { name: "Sign in" })).toBeFocused();
  }
});

test("a rate-limited code says how long to wait and stays at the code step", async ({ page }) => {
  await stubAuth(page, { [TOTP]: { status: 429, json: RATE_LIMITED, headers: { "X-Retry-After": "3" } } });
  const dialog = await openSignIn(page);
  await toCodeStep(dialog);
  await submitCode(dialog, "123456");

  await expect(dialog.getByRole("alert")).toHaveText("Too many tries. Try again in 3 seconds.");
  await expect(dialog.getByLabel("Code")).toHaveValue("123456");
  await expect(dialog.getByRole("button", { name: "Verify" })).toBeFocused();
});

test("the password, then a code, then /api/me signs the owner in; Sign out then keeps the email and starts on Password", async ({
  page,
}) => {
  const api = await stubAuth(page);
  const dialog = await openSignIn(page);
  await toCodeStep(dialog);
  api.replies["/api/me"] = OWNER;
  const verdict = page.waitForRequest("**/api/me");
  await submitCode(dialog, "123456");
  await verdict;

  await expect(dialog.getByText("Signed in", { exact: true })).toBeVisible();
  await expect(dialog.getByText(EMAIL, { exact: true })).toBeVisible();
  const signOut = dialog.getByRole("button", { name: "Sign out" });
  await expect(signOut).toBeFocused();
  await expect(signOut, "the status says nothing, so Sign out reads the email").toHaveAccessibleDescription(EMAIL);
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(dialog.getByRole("status")).toHaveText("");
  expect(paths(api.sent)).toEqual(["POST /api/auth/sign-in/email", `POST ${TOTP}`]);
  expect(api.meAfter.at(-1), "GET /api/me after the code").toBe(2);

  await signOut.click();
  await expect(dialog.getByRole("status")).toHaveText("Signed out.");
  await expect(dialog.getByLabel("Email")).toHaveValue(EMAIL);
  await expect(dialog.getByLabel("Password")).toBeFocused();
  expect(paths(api.sent).at(-1)).toBe("POST /api/auth/sign-out");
});

test("each new step takes focus as it appears, so focus never rests on the page in between", async ({ page }) => {
  const api = await stubAuth(page);
  const dialog = await openSignIn(page);
  await expect(dialog.getByLabel("Email")).toBeFocused();
  // A mutation observer runs before the browser can paint: it sees where focus is as each change lands.
  await dialog.evaluate((element) => {
    const seen: string[] = [];
    (window as unknown as { __focusAtChange?: string[] }).__focusAtChange = seen;
    new MutationObserver(() => {
      const active = document.activeElement;
      seen.push(active === document.body ? "the page" : (active?.getAttribute("name") ?? active?.textContent ?? ""));
    }).observe(element, { childList: true, subtree: true, characterData: true });
  });
  await toCodeStep(dialog);
  api.replies["/api/me"] = OWNER;
  await submitCode(dialog, "123456");
  const signOut = dialog.getByRole("button", { name: "Sign out" });
  await expect(signOut).toBeFocused();
  await signOut.click();
  await expect(dialog.getByLabel("Password")).toBeFocused();

  const seen = await page.evaluate(() => (window as unknown as { __focusAtChange: string[] }).__focusAtChange);
  expect(seen, "focus at each change").toEqual(expect.arrayContaining(["code", "Sign out", "password"]));
  expect(seen, "focus at each change").not.toContain("the page");
});

test(SIGN_OUT_LOOK, ({ page }) => signOutKeepsTheLook(page));

test("a failed sign-out stays signed in, says so, and keeps focus on Sign out", async ({ page }) => {
  await stubAuth(page, { "/api/me": OWNER, "/api/auth/sign-out": { status: 503, json: { error: "Sign-in is not configured." } } });
  const dialog = await openSignIn(page);
  const signOut = dialog.getByRole("button", { name: "Sign out" });
  await expect(signOut).toBeFocused();
  await signOut.click();

  await expect(dialog.getByRole("alert")).toHaveText("Sign-out failed. Try again.");
  await expect(signOut).toBeFocused();
  await expect(signOut).toHaveAccessibleDescription(`${EMAIL} Sign-out failed. Try again.`);
  await expect(dialog.getByText(EMAIL, { exact: true })).toBeVisible();
});

test("each /api/me refusal after a code goes back to the password step with its message; a 503 is asked twice first", async ({
  page,
}) => {
  const api = await stubAuth(page);
  const dialog = await openSignIn(page);
  for (const [reply, message, asks] of ME_REFUSALS) {
    api.replies["/api/me"] = reply;
    await toCodeStep(dialog);
    await submitCode(dialog, "123456");

    const label = JSON.stringify(reply.json);
    await expect(dialog.getByRole("alert"), label).toHaveText(message);
    await expect(dialog.getByLabel("Email")).toHaveValue(EMAIL);
    await expect(dialog.getByLabel("Password")).toBeFocused();
    expect(api.meAfter.filter((before) => before === api.sent.length).length, label).toBe(asks);
  }
});

test("a lost /api/me after a code is asked again, and its answer signs the owner in", async ({ page }) => {
  const api = await stubAuth(page);
  const dialog = await openSignIn(page);
  await toCodeStep(dialog);
  api.replies["/api/me"] = OWNER;
  let asked = 0;
  await page.route("**/api/me", (route) => (asked++ === 0 ? route.abort() : route.fallback()));
  await submitCode(dialog, "123456");

  await expect(dialog.getByRole("button", { name: "Sign out" })).toBeFocused();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  expect(asked, "asked twice").toBe(2);
});

test("each /api/me refusal at load leaves the form at rest", async ({ page }) => {
  const api = await stubAuth(page);
  for (const [reply] of ME_REFUSALS) {
    api.replies["/api/me"] = reply;
    const answered = page.waitForResponse("**/api/me");
    const dialog = await openSignIn(page);
    await answered;
    await settle(page);

    const label = String(reply.status);
    await expect(dialog.getByLabel("Email"), label).toBeFocused();
    await expect(dialog.getByRole("alert"), label).toHaveCount(0);
    await expect(dialog.getByRole("status"), label).toHaveText("");
    await expect(dialog.getByText("Signed in"), label).toHaveCount(0);
    expect(await fillHints(dialog), label).toEqual(PASSWORD_STEP_HINTS);
  }
  expect(api.sent).toEqual([]);
});

test("a late /api/me 200 shows the signed-in view, unless the owner has started typing", async ({ page }) => {
  await stubAuth(page);
  const typed = await hold(page, "**/api/me", OWNER);
  let dialog = await openSignIn(page);
  const email = dialog.getByLabel("Email");
  await expect(email).toBeFocused();
  await email.fill(EMAIL);
  typed.release();
  await typed.answered();
  await settle(page);
  await expect(email).toBeFocused();
  await expect(email).toHaveValue(EMAIL);
  await expect(dialog.getByText("Signed in"), "typed").toHaveCount(0);

  const untouched = await hold(page, "**/api/me", OWNER);
  dialog = await openSignIn(page);
  await expect(dialog.getByLabel("Email")).toBeFocused();
  untouched.release();
  await expect(dialog.getByRole("button", { name: "Sign out" }), "not typed").toBeFocused();
  await expect(dialog.getByText(EMAIL, { exact: true })).toBeVisible();
});

/** Right after the /api/me check is sent, fills both fields as a password manager does; the read says whether the form was still inert. */
async function fillOnCheck(page: Page) {
  await page.addInitScript((email) => {
    const send = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const sent = send(input, init);
      setTimeout(() => {
        const fields = document.querySelectorAll<HTMLInputElement>('[role="dialog"] input');
        if (input !== "/api/me" || fields.length !== 2 || fields[0].value !== "") {
          return;
        }
        const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        const fill = (field: HTMLInputElement, value: string) => {
          setValue?.call(field, value);
          field.dispatchEvent(new Event("input", { bubbles: true }));
        };
        fill(fields[0], email);
        fill(fields[1], "filled");
        (window as unknown as { __filledInert?: boolean }).__filledInert =
          fields[0].closest<HTMLElement>('[role="dialog"]')?.inert;
      });
      return sent;
    };
  }, EMAIL);
  return () => page.evaluate(() => (window as unknown as { __filledInert?: boolean }).__filledInert);
}

test("a fill before the form shows, like a password manager's, keeps the /api/me check", async ({ page }) => {
  await stubAuth(page);
  const me = await hold(page, "**/api/me", OWNER);
  const filledInert = await fillOnCheck(page);
  const dialog = await openSignIn(page);
  await expect(dialog.getByLabel("Email")).toHaveValue(EMAIL);
  expect(await filledInert(), "filled while the form was inert").toBe(true);
  me.release();
  await expect(dialog.getByRole("button", { name: "Sign out" })).toBeFocused();
  await expect(dialog.getByRole("status")).toHaveText("");
});

test("a late reply, a new step or a refused field, leaves focus where it went outside the dialog, and a sign-in says so", async ({
  page,
}) => {
  await stubAuth(page);
  const experience = tab(page, "Experience");
  const wrong = await hold(page, "**/api/auth/sign-in/email", refused(401, "INVALID_EMAIL_OR_PASSWORD"));
  let dialog = await openSignIn(page);
  await submitPassword(dialog);
  await expect(dialog.getByRole("status")).toHaveText("Signing in…");
  expect(await statusHeight(dialog), "seen").toBeGreaterThan(0);
  await experience.focus();
  wrong.release();
  await expect(dialog.getByRole("alert")).toHaveText("Wrong email or password.");
  await settle(page);
  await expect(experience, "a refused field").toBeFocused();

  const signedIn = await hold(page, "**/api/me", OWNER);
  dialog = await openSignIn(page);
  await expect(dialog.getByLabel("Email")).toBeFocused();
  await experience.focus();
  signedIn.release();
  const signOut = dialog.getByRole("button", { name: "Sign out" });
  await expect(signOut).toBeVisible();
  await expect(dialog.getByRole("status"), "the check at load").toHaveText("Signed in.");
  expect(await statusHeight(dialog), "heard, not seen").toBe(0);
  await settle(page);
  await expect(experience, "a new step").toBeFocused();
  await expect(signOut).not.toBeFocused();
});

test("a refused field leaves focus where the owner moved it while the reply was out, and doesn't select what they typed", async ({
  page,
}) => {
  await stubAuth(page);
  const wrong = await hold(page, "**/api/auth/sign-in/email", refused(401, "INVALID_EMAIL_OR_PASSWORD"));
  const dialog = await openSignIn(page);
  const status = dialog.getByRole("status");
  const email = dialog.getByLabel("Email");
  await submitPassword(dialog);
  await expect(status).toHaveText("Signing in…");
  await email.focus();
  wrong.release();
  await expect(dialog.getByRole("alert")).toHaveText("Wrong email or password.");
  await settle(page);
  await expect(email, "moved").toBeFocused();
  await expect(email).toHaveValue(EMAIL);

  const typed = await hold(page, `**${TOTP}`, refused(401, "INVALID_CODE"));
  await page.unroute("**/api/auth/sign-in/email");
  await toCodeStep(dialog);
  const code = dialog.getByLabel("Code");
  await code.fill("123456");
  await code.press("Enter");
  await expect(status).toHaveText("Signing in…");
  await page.keyboard.type("7");
  typed.release();
  await expect(dialog.getByRole("alert")).toHaveText("Wrong code, or one already used: wait for the next code.");
  await settle(page);
  await expect(code).toBeFocused();
  await expect(code).toHaveValue("1234567");
  expect(await selection(code), "typed, so not selected").toEqual([7, 7]);
});

test("a code accepted after focus left the dialog leaves it there, and the status says Signed in. to screen readers", async ({
  page,
}) => {
  const api = await stubAuth(page);
  const accepted = await hold(page, `**${TOTP}`, { status: 200, json: { token: "session-token", user: { email: EMAIL } } });
  const dialog = await openSignIn(page);
  await toCodeStep(dialog);
  api.replies["/api/me"] = OWNER;
  await submitCode(dialog, "123456");
  await expect(dialog.getByRole("status")).toHaveText("Signing in…");
  const experience = tab(page, "Experience");
  await experience.focus();
  accepted.release();
  await expect(dialog.getByRole("status")).toHaveText("Signed in.");
  expect(await statusHeight(dialog), "heard, not seen").toBe(0);
  await expect(dialog.getByRole("button", { name: "Sign out" })).toBeVisible();
  await expect(experience).toBeFocused();
});

test("a code step reached after focus left the dialog leaves it there and tells screen readers what to enter; a wrong code there is the alert's to say", async ({
  page,
}) => {
  await stubAuth(page);
  const experience = tab(page, "Experience");
  const codeStep = await hold(page, "**/api/auth/sign-in/email", {
    status: 200,
    json: { twoFactorRedirect: true, twoFactorMethods: ["totp"] },
  });
  const dialog = await openSignIn(page);
  const status = dialog.getByRole("status");
  await submitPassword(dialog);
  await expect(status).toHaveText("Signing in…");
  await experience.focus();
  codeStep.release();
  await expect(dialog.getByLabel("Code")).toBeVisible();
  await expect(status).toHaveText(CODE_SHAPE);
  expect(await statusHeight(dialog), "heard, not seen").toBe(0);
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await settle(page);
  await expect(experience, "a new step").toBeFocused();

  const wrong = await hold(page, `**${TOTP}`, refused(401, "INVALID_CODE"));
  await submitCode(dialog, "123456");
  await expect(status).toHaveText("Signing in…");
  await experience.focus();
  wrong.release();
  await expect(dialog.getByRole("alert")).toHaveText("Wrong code, or one already used: wait for the next code.");
  await settle(page);
  await expect(status, "the same step").toHaveText("");
  await expect(experience).toBeFocused();
});

test("signed in before the form shows, with focus on the tab that went Back, the reveal moves focus to Sign out and the status stays empty", async ({
  page,
}) => {
  test.setTimeout(60_000); // full motion runs slow on CI
  await stubAuth(page, { "/api/me": OWNER });
  const dialog = await openSignIn(page);
  const experience = tab(page, "Experience");
  await experience.click();
  await waitForArrival(page, "saturn");
  await expect(experience).toBeFocused();
  // Full motion: the hole forms 1.8 s or more after Back, long after /api/me answers.
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  await page.goBack();
  await expect(page.locator("[data-sign-out]")).toBeAttached();
  const inert = await page.locator('[role="dialog"]').evaluate((element) => (element as HTMLElement).inert);
  expect(inert, "signed in before the form showed").toBe(true);
  await expect(experience).toBeFocused();

  await waitForSunPhase(page, "formed", 45_000);
  await expect(dialog.getByRole("button", { name: "Sign out" })).toBeFocused();
  await expect(dialog.getByRole("status")).toHaveText("");
});

test("signed in, it shows Signed in, the email, and Sign out but no name, app cards or Account button, in the right-hand half, right of the disk", async ({
  page,
}) => {
  await stubAuth(page, { "/api/me": OWNER });
  const dialog = await openSignIn(page);
  const signOut = dialog.getByRole("button", { name: "Sign out" });
  await expect(signOut).toBeFocused();
  await expectSeen(signOut);
  await expect(dialog).toHaveAccessibleName("Sign in");
  await expect(dialog.getByRole("button")).toHaveText(["Sign out"]);
  await expect(dialog.locator("input")).toHaveCount(0);
  await expect(dialog.getByRole("link"), "no app cards, which only the app host's landing shows").toHaveCount(0);
  await expect(page.getByRole("button", { name: "Account" }), "nor its Account button").toHaveCount(0);
  await expect(page.getByText("Lovelace"), "nor the name, which only the landing's Account tab shows").toHaveCount(0);
  await expect(page.getByRole("tab"), "nor its tabs").toHaveCount(0);

  const { width } = page.viewportSize() ?? { width: 0 };
  const box = await dialog.boundingBox();
  expect(box?.x ?? Number.NaN, "right of the middle").toBeGreaterThanOrEqual(width / 2);
  expect((box?.x ?? Number.NaN) + (box?.width ?? 0), "inside the right edge").toBeLessThanOrEqual(width);
  const hole = await readSun(page);
  for (const part of [dialog.getByText("Signed in", { exact: true }), dialog.getByText(EMAIL, { exact: true }), signOut]) {
    await expect(part).toBeVisible();
    expect((await part.boundingBox())?.x ?? 0, "right of the disk").toBeGreaterThan(hole.x + hole.r * (3.2 / 2.3));
  }

  await page.keyboard.press("Escape");
  await expect(page).toHaveURL("/system");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: "gahyki" })).toBeFocused();
});

test("a member's session shows the email and Member, a premium one Premium; the owner's shows no role", async ({ page }) => {
  const member = "member@example.com";
  const api = await stubAuth(page, { "/api/me": { status: 200, json: { email: member, role: "member" } } });
  let dialog = await openSignIn(page);
  await expect(dialog.getByRole("button", { name: "Sign out" })).toBeFocused();
  await expect(dialog.getByText(member, { exact: true })).toBeVisible();
  await expect(dialog.getByText("Member", { exact: true })).toBeVisible();

  api.replies["/api/me"] = { status: 200, json: { email: "premium@example.com", role: "premium" } };
  dialog = await openSignIn(page);
  await expect(dialog.getByRole("button", { name: "Sign out" })).toBeFocused();
  await expect(dialog.getByText("premium@example.com", { exact: true })).toBeVisible();
  await expect(dialog.getByText("Premium", { exact: true })).toBeVisible();
  await expect(dialog.getByText("Member", { exact: true })).toHaveCount(0);

  api.replies["/api/me"] = OWNER;
  dialog = await openSignIn(page);
  await expect(dialog.getByRole("button", { name: "Sign out" })).toBeFocused();
  await expect(dialog.getByText("Member", { exact: true })).toHaveCount(0);
  await expect(dialog.getByText("Premium", { exact: true })).toHaveCount(0);

  api.replies["/api/me"] = { status: 200, json: { email: EMAIL } };
  dialog = await openSignIn(page);
  await expect(dialog.getByLabel("Email"), "a 200 without a role is not signed in").toBeFocused();
});

test("signed in, Sign out keeps a focus outline under forced colors", async ({ page }) => {
  await page.emulateMedia({ forcedColors: "active" });
  await stubAuth(page, { "/api/me": OWNER });
  const dialog = await openSignIn(page);
  const signOut = dialog.getByRole("button", { name: "Sign out" });
  await expect(signOut).toBeFocused();
  await expectOutlineOnFocus(signOut);
});

test("the other pages send nothing to /api/me or /api/auth, so look the same signed in or not, and show no sign-in; the sun asks", async ({
  page,
}) => {
  const api = await stubAuth(page, { "/api/me": OWNER });
  for (const [path, view] of [
    ["/", "earth"],
    ["/system", "overview"],
    ["/experience", "saturn"],
  ]) {
    await page.goto(path);
    await waitForArrival(page, view);
    await expect(page.getByText("Signed in"), path).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Sign out" }), path).toHaveCount(0);
  }
  expect(api.meAfter, "no /api/me requests").toEqual([]);
  expect(api.sent, "no /api/auth requests").toEqual([]);

  await page.goto("/system");
  await waitForArrival(page, "overview");
  await clickSun(page);
  await waitForSunPhase(page, "formed");
  await expect(page.getByRole("dialog", { name: "Sign in" }).getByRole("button", { name: "Sign out" })).toBeFocused();
  expect(api.meAfter.length, "the sun asks /api/me").toBeGreaterThan(0);
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("signed in, it stacks across the bottom, with a 44px+ Sign out above the tab bar", async ({ page }) => {
    await stubAuth(page, { "/api/me": OWNER });
    const dialog = await openSignIn(page);
    const signOut = dialog.getByRole("button", { name: "Sign out" });
    await expect(signOut).toBeFocused();
    await expectSeen(signOut);

    await expectStacked(page, dialog);
    const button = await signOut.boundingBox();
    expect(button?.height ?? 0, "a 44px+ button").toBeGreaterThanOrEqual(44);
    expect((button?.y ?? Number.POSITIVE_INFINITY) + (button?.height ?? 0), "above the tab bar").toBeLessThanOrEqual(
      await tabBarTop(page),
    );
  });

  test(SIGN_OUT_LOOK, ({ page }) => signOutKeepsTheLook(page));

  test("at the code step, the Code field is touch-sized and types without its label's tracking", async ({ page }) => {
    await stubAuth(page);
    const dialog = await openSignIn(page);
    await toCodeStep(dialog);
    await expectTouchSized(dialog);
    await expectNormalLetterSpacing(dialog);
  });
});

test.describe("phone on its side", () => {
  test.use({ viewport: { width: 568, height: 320 }, isMobile: true, hasTouch: true });

  test("signed in at 568x320, it sits right of the disk, left of the back button, above the tab bar, and a long email wraps", async ({
    page,
  }) => {
    const long = "first.middle.lastname.owner@subdomain.example.com";
    await stubAuth(page, { "/api/me": { status: 200, json: { email: long, role: "owner" } } });
    const dialog = await openSignIn(page);
    const signOut = dialog.getByRole("button", { name: "Sign out" });
    await expect(signOut).toBeFocused();
    await expectSeen(signOut);

    const hole = await readSun(page);
    const bar = await tabBarTop(page);
    const back = await page.getByRole("button", { name: "Back to the solar system" }).boundingBox();
    expect(back).toBeTruthy();
    const email = dialog.getByText(long, { exact: true });
    for (const part of [dialog.getByText("Signed in", { exact: true }), email, signOut]) {
      const box = (await part.boundingBox()) ?? { x: 0, y: 0, width: 0, height: 0 };
      expect(box.y, "below the top edge").toBeGreaterThanOrEqual(0);
      expect(box.y + box.height, "above the tab bar").toBeLessThanOrEqual(bar);
      expect(box.x + box.width, "left of the back button").toBeLessThanOrEqual(back?.x ?? 0);
      expect(box.x, "right of the disk").toBeGreaterThan(hole.x + hole.r * (3.2 / 2.3));
    }
    const lines = await email.evaluate(
      (element) => element.getBoundingClientRect().height / Number.parseFloat(getComputedStyle(element).lineHeight),
    );
    expect(lines, "the email wraps").toBeGreaterThanOrEqual(2);
    expect(await overflowing(dialog)).toEqual([]);
  });

  test(SIGN_OUT_LOOK, ({ page }) => signOutKeepsTheLook(page));

  test("at the code step at 568x320, error line included, it sits right of the disk, left of the back button, above the tab bar", async ({
    page,
  }) => {
    await stubAuth(page);
    const dialog = await openSignIn(page);
    await toCodeStep(dialog);
    await submitCode(dialog, "12345");
    const alert = dialog.getByRole("alert");
    await expect(alert).toHaveText(CODE_SHAPE);

    const hole = await readSun(page);
    const bar = await tabBarTop(page);
    await expect.poll(async () => (await alert.boundingBox())?.y ?? Number.POSITIVE_INFINITY).toBeLessThan(bar);
    const back = await page.getByRole("button", { name: "Back to the solar system" }).boundingBox();
    expect(back).toBeTruthy();
    const parts = await dialog
      .locator("label, input, button, [role=alert]")
      .evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().toJSON()));
    expect(parts.length).toBe(4);
    for (const part of parts as DOMRect[]) {
      expect(part.top, "below the top edge").toBeGreaterThanOrEqual(0);
      expect(part.bottom, "above the tab bar").toBeLessThanOrEqual(bar);
      expect(part.right, "left of the back button").toBeLessThanOrEqual(back?.x ?? 0);
      expect(part.left, "right of the disk").toBeGreaterThan(hole.x + hole.r * (3.2 / 2.3));
    }
    expect(await overflowing(dialog)).toEqual([]);
  });
});

test.describe("a short, narrow window, like a desktop zoomed to 300-400%", () => {
  for (const viewport of [
    { width: 320, height: 256 },
    { width: 455, height: 256 },
  ]) {
    test.describe(`${viewport.width}x${viewport.height}`, () => {
      test.use({ viewport });

      test("signed in at load, Sign out takes focus above the tab bar", async ({ page }) => {
        await stubAuth(page, { "/api/me": OWNER });
        const dialog = await openSignIn(page);
        const signOut = dialog.getByRole("button", { name: "Sign out" });
        await expect(signOut).toBeFocused();
        await expectSeen(signOut);
        const bar = await tabBarTop(page);
        await expect
          .poll(async () => {
            const box = await signOut.boundingBox();
            return (box?.y ?? Number.POSITIVE_INFINITY) + (box?.height ?? 0);
          }, "the focused control is above the tab bar")
          .toBeLessThanOrEqual(bar);
      });

      test("a fill before the form shows puts focus on Password, above the tab bar", async ({ page }) => {
        await stubAuth(page);
        const filledInert = await fillOnCheck(page);
        const dialog = await openSignIn(page);
        const password = dialog.getByLabel("Password");
        await expect(password).toBeFocused();
        expect(await filledInert(), "filled while the form was inert").toBe(true);
        const bar = await tabBarTop(page);
        await expect.poll(() => bottomOf(password), "the focused control is above the tab bar").toBeLessThanOrEqual(bar);
      });

      test("from the password to the code to signed in, each step's focused control is above the tab bar", async ({
        page,
      }) => {
        const api = await stubAuth(page);
        const dialog = await openSignIn(page);
        const bar = await tabBarTop(page);
        const focusedBottom = () =>
          page.evaluate(() => document.activeElement?.getBoundingClientRect().bottom ?? Number.POSITIVE_INFINITY);
        // Keys only, as a user tabs: Playwright's fill selects before it focuses, which scrolls differently.
        await expect(dialog.getByLabel("Email")).toBeFocused();
        await page.keyboard.type(EMAIL);
        await page.keyboard.press("Tab");
        await expect(dialog.getByLabel("Password")).toBeFocused();
        await expect.poll(focusedBottom, "Password").toBeLessThanOrEqual(bar);

        await page.keyboard.type(PASSWORD);
        await page.keyboard.press("Enter");
        await expect(dialog.getByLabel("Code")).toBeFocused();
        await expect.poll(focusedBottom, "Code").toBeLessThanOrEqual(bar);

        api.replies["/api/me"] = OWNER;
        await page.keyboard.type("123456");
        await page.keyboard.press("Enter");
        await expect(dialog.getByRole("button", { name: "Sign out" })).toBeFocused();
        await expect.poll(focusedBottom, "Sign out").toBeLessThanOrEqual(bar);
      });

      test("a late /api/me 200 moves focus to Sign out above the tab bar", async ({ page }) => {
        await stubAuth(page);
        const late = await hold(page, "**/api/me", OWNER);
        const dialog = await openSignIn(page);
        await expect(dialog.getByLabel("Email")).toBeFocused();
        late.release();
        const signOut = dialog.getByRole("button", { name: "Sign out" });
        await expect(signOut).toBeFocused();
        const bar = await tabBarTop(page);
        await expect
          .poll(async () => {
            const box = await signOut.boundingBox();
            return (box?.y ?? Number.POSITIVE_INFINITY) + (box?.height ?? 0);
          }, "the focused control is above the tab bar")
          .toBeLessThanOrEqual(bar);
      });
    });
  }
});

test("off the app host, /sign-in leaves a #continue= fragment in the address: only the app host's page takes an app's request", async ({ page }) => {
  await page.goto("/sign-in#continue=response_type=code");
  await waitForSunPhase(page, "formed");
  await expect(page).toHaveURL(/\/sign-in#continue=response_type=code$/);
});
