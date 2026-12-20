import { expect, type Locator, type Page, type Route } from "@playwright/test";
import { qrDrawing } from "../../src/ui/signIn/qrPath";
import { test } from "../fixtures";
import {
  clickSun,
  expectNormalLetterSpacing,
  expectPasswordShown,
  expectStacked,
  expectTouchSized,
  fillHints,
  readQrShot,
  selection,
  waitForArrival,
  waitForSunPhase,
} from "../helpers";

const TOKEN = "aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dE";
const LINK = `/sign-in#invite=${TOKEN}`;
const EMAIL = "member@example.com";
const PASSWORD = "correct horse battery 42";
const SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
const TOTP_URI = `otpauth://totp/Gahyki:member%40example.com?secret=${SECRET}&issuer=Gahyki&digits=6&period=30`;
const BACKUP_CODES = Array.from({ length: 10 }, (_, i) => `abcd${i}-efgh${i}`);
const CHECK = "/api/auth/register/check";
const START = "/api/auth/register/start";
const FINISH = "/api/auth/register/finish";
const LENGTH = "Use 12 to 128 characters.";
const KEEP_CODES = "Each works once. Save them now; they aren't shown again.";
const REGISTER_TITLE = "Create account — Jason Kim";
const INVALID_INVITE =
  "This invite isn't valid. It may have expired, been used or been cancelled. If you haven't registered, ask for a new invite.";
const QR_LABEL = "QR code for your authenticator app";
/** The names the password step sends with the token to start and to finish. */
const NAMES = { firstName: "Ada", lastName: "Lovelace" };
const CHARACTERS = "Names can only use letters (accents are fine), numbers, and basic punctuation.";
/** The fill hints of the password step, the names between the email and the passwords. */
const PASSWORD_STEP_HINTS = (type: "password" | "text") => [
  {},
  { name: "email", type: "text", autocomplete: "username" },
  { name: "firstName", type: "text", autocomplete: "given-name" },
  { name: "lastName", type: "text", autocomplete: "family-name" },
  { name: "password", type, autocomplete: "new-password" },
  { name: "repeat", type, autocomplete: "new-password" },
];

type Reply = { status: number; json?: unknown; headers?: Record<string, string> };
type Sent = { method: string; path: string; type: string | undefined; body: unknown };

/** Better Auth's error body; the page never shows its message. */
const refused = (status: number, code: string): Reply => ({ status, json: { message: "Server words.", code } });

/** The schema's refusal of a name, which names the field but never the value. */
const nameRefused = (field: "firstName" | "lastName"): Reply => ({
  status: 400,
  json: {
    message: `[body.${field}] Invalid string: must hold only Latin letters, numbers and basic punctuation`,
    code: "VALIDATION_ERROR",
  },
});

const fulfill = (route: Route, reply: Reply) =>
  route.fulfill({ status: reply.status, headers: reply.headers, json: reply.json });

/**
 * Stubs /api/me (signed out) and /api/auth/* with the current reply per path, which a test may
 * change at any point, and records what reaches /api/auth. Every request the page makes is kept
 * in `requests`, with its headers, to show where the token goes.
 */
async function stubApi(page: Page, overrides: Record<string, Reply> = {}) {
  const replies: Record<string, Reply> = {
    "/api/me": { status: 401, json: { error: "Sign in to continue.", code: "signed_out" } },
    [CHECK]: { status: 200, json: { email: EMAIL } },
    [START]: { status: 200, json: { totpURI: TOTP_URI } },
    [FINISH]: { status: 200, json: { email: EMAIL, backupCodes: BACKUP_CODES } },
    "/api/auth/sign-in/email": { status: 200, json: { twoFactorRedirect: true, twoFactorMethods: ["totp"] } },
    "/api/auth/two-factor/verify-totp": { status: 200, json: { token: "session-token", user: { email: EMAIL } } },
    ...overrides,
  };
  const sent: Sent[] = [];
  const requests: { url: string; headers: Record<string, string>; body: string | null }[] = [];
  page.on("request", (request) =>
    requests.push({ url: request.url(), headers: request.headers(), body: request.postData() }),
  );
  await page.route("**/api/me", (route) => fulfill(route, replies["/api/me"]));
  await page.route("**/api/auth/**", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    sent.push({ method: request.method(), path, type: request.headers()["content-type"], body: request.postDataJSON() });
    return fulfill(route, replies[path] ?? { status: 404, json: { error: "Not found." } });
  });
  return { replies, sent, requests };
}

/** Holds every request to `url` until `release()`, then answers `reply`. */
async function hold(page: Page, url: string, reply: Reply) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(url, (route) => held.then(() => fulfill(route, reply)).catch(() => {}));
  return { release };
}

async function openLink(page: Page, link = LINK) {
  await page.goto(link);
  await waitForSunPhase(page, "formed");
  return page.getByRole("dialog", { name: "Create account" });
}

/** Fills the password step's names, which come before the passwords. */
async function fillNames(dialog: Locator, names = NAMES) {
  await dialog.getByLabel("First name", { exact: true }).fill(names.firstName);
  await dialog.getByLabel("Last name", { exact: true }).fill(names.lastName);
}

async function toCodeStep(dialog: Locator) {
  await fillNames(dialog);
  await dialog.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await dialog.getByLabel("Repeat password").fill(PASSWORD);
  await dialog.getByRole("button", { name: "Continue" }).click();
  await expect(dialog.getByLabel("Code", { exact: true })).toBeFocused();
}

async function submitCode(dialog: Locator, code: string) {
  await dialog.getByLabel("Code", { exact: true }).fill(code);
  await dialog.getByRole("button", { name: "Create account" }).click();
}

const paths = (sent: Sent[]) => sent.map((request) => `${request.method} ${request.path}`);

/** Whether `text` is anywhere the page keeps things: its markup, storage, URL or history state. */
async function pageHolds(page: Page, text: string) {
  return page.evaluate(
    (needle) =>
      [
        document.documentElement.outerHTML,
        JSON.stringify({ ...localStorage }),
        JSON.stringify({ ...sessionStorage }),
        document.cookie,
        location.href,
        JSON.stringify(history.state),
      ].some((place) => place.includes(needle)),
    text,
  );
}

test("an invite link leaves the address bar, and the token goes only in register POST bodies; the email is read only", async ({
  page,
}) => {
  const logged: string[] = [];
  page.on("console", (message) => logged.push(message.text()));
  const api = await stubApi(page);
  const dialog = await openLink(page);

  const email = dialog.getByLabel("Email");
  await expect(email).toHaveValue(EMAIL);
  await expect(email).toHaveAttribute("readonly");
  await email.press("x");
  await expect(email, "typing changes nothing").toHaveValue(EMAIL);
  expect(await fillHints(dialog)).toEqual(PASSWORD_STEP_HINTS("password"));
  await expect(page).toHaveURL("/sign-in");
  await expect(page, "the tab names the registration").toHaveTitle(REGISTER_TITLE);
  await expect(dialog.getByText(LENGTH), "the length rule shows before any error").toBeVisible();
  await expect(dialog.getByLabel("Password", { exact: true })).toHaveAccessibleDescription(LENGTH);
  expect(await page.evaluate(() => [location.hash, history.length])).toEqual(["", 2]);
  expect(await pageHolds(page, TOKEN), "the token is kept in memory only").toBe(false);

  await fillNames(dialog);
  await dialog.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await dialog.getByLabel("Repeat password").fill(PASSWORD);
  expect(await pageHolds(page, PASSWORD), "typed passwords stay out of the markup").toBe(false);
  await dialog.getByRole("button", { name: "Continue" }).click();
  await expect(dialog.getByLabel("Code", { exact: true })).toBeFocused();
  expect(await pageHolds(page, TOKEN)).toBe(false);
  await submitCode(dialog, "123456");
  await expect(dialog.getByText("Your account is ready.")).toBeVisible();
  expect(await pageHolds(page, TOKEN)).toBe(false);
  expect(await pageHolds(page, PASSWORD), "the password is never in the markup").toBe(false);

  expect(api.sent).toEqual([
    { method: "POST", path: CHECK, type: "application/json", body: { token: TOKEN } },
    { method: "POST", path: START, type: "application/json", body: { token: TOKEN, ...NAMES } },
    {
      method: "POST",
      path: FINISH,
      type: "application/json",
      body: { token: TOKEN, password: PASSWORD, code: "123456", ...NAMES },
    },
  ]);
  const carriers = api.requests.filter(
    (request) => request.url.includes(TOKEN) || Object.values(request.headers).some((value) => value.includes(TOKEN)),
  );
  expect(carriers, "no URL or header, Referer included, carries the token").toEqual([]);
  expect(
    api.requests.filter((request) => request.body?.includes(TOKEN)).map((request) => new URL(request.url).pathname),
  ).toEqual([CHECK, START, FINISH]);
  expect(
    api.requests.filter((request) => request.body?.includes(PASSWORD)).map((request) => new URL(request.url).pathname),
    "the password goes to finish only",
  ).toEqual([FINISH]);
  expect(
    api.requests.filter((request) => request.body?.includes(NAMES.lastName)).map((request) => new URL(request.url).pathname),
    "the names go to start, then to finish",
  ).toEqual([START, FINISH]);
  expect(logged.filter((line) => line.includes(TOKEN) || line.includes(PASSWORD)), "the console").toEqual([]);
});

test("a short, long or mismatched password sends nothing, says why, and selects the field to fix", async ({ page }) => {
  const api = await stubApi(page);
  const dialog = await openLink(page);
  await fillNames(dialog);
  const password = dialog.getByLabel("Password", { exact: true });
  const repeat = dialog.getByLabel("Repeat password");
  for (const typed of ["x".repeat(11), "x".repeat(129)]) {
    await password.fill(typed);
    await repeat.fill(typed);
    await dialog.getByRole("button", { name: "Continue" }).click();
    await expect(dialog.getByRole("alert")).toHaveText(LENGTH);
    await expect(password).toHaveAttribute("aria-invalid", "true");
    await expect(password).toBeFocused();
    expect(await selection(password)).toEqual([0, typed.length]);
  }
  await password.fill(PASSWORD);
  await repeat.fill(`${PASSWORD}!`);
  await dialog.getByRole("button", { name: "Continue" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("The passwords don't match.");
  await expect(repeat).toHaveAttribute("aria-invalid", "true");
  await expect(repeat).toBeFocused();
  await expect(password).not.toHaveAttribute("aria-invalid", "true");
  expect(paths(api.sent)).toEqual([`POST ${CHECK}`]);
});

test("both names are required: empty, the browser's own check holds the form; spaces alone send nothing and say which; they go to start trimmed", async ({
  page,
}) => {
  const api = await stubApi(page);
  const dialog = await openLink(page);
  const first = dialog.getByLabel("First name", { exact: true });
  const last = dialog.getByLabel("Last name", { exact: true });
  for (const field of [first, last]) {
    await expect(field).toHaveAttribute("required");
    await expect(field).toHaveAttribute("maxlength", "100");
  }
  const fillPasswords = async () => {
    await dialog.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await dialog.getByLabel("Repeat password").fill(PASSWORD);
  };
  await fillPasswords();
  await dialog.getByRole("button", { name: "Continue" }).click();
  expect(await first.evaluate((input: HTMLInputElement) => input.validity.valueMissing), "held by the browser").toBe(true);
  await expect(first).toBeFocused();

  for (const [field, other, message] of [
    [first, last, "Enter your first name."],
    [last, first, "Enter your last name."],
  ] as const) {
    await fillNames(dialog);
    await field.fill("   ");
    await fillPasswords();
    await dialog.getByRole("button", { name: "Continue" }).click();
    await expect(dialog.getByRole("alert")).toHaveText(message);
    await expect(field).toHaveAttribute("aria-invalid", "true");
    await expect(field).toHaveAccessibleDescription(message);
    await expect(field).toBeFocused();
    await expect(other).not.toHaveAttribute("aria-invalid", "true");
  }
  expect(paths(api.sent), "nothing sent").toEqual([`POST ${CHECK}`]);

  await fillNames(dialog, { firstName: "  Ada ", lastName: " Lovelace  " });
  await fillPasswords();
  await dialog.getByRole("button", { name: "Continue" }).click();
  await expect(dialog.getByLabel("Code", { exact: true })).toBeFocused();
  expect(api.sent.find((request) => request.path === START)?.body).toEqual({ token: TOKEN, ...NAMES });
});

test("a name the server's rule refuses, at start or at finish, comes back on its own field at the password step", async ({
  page,
}) => {
  const api = await stubApi(page, { [START]: nameRefused("lastName") });
  const dialog = await openLink(page);
  const first = dialog.getByLabel("First name", { exact: true });
  const last = dialog.getByLabel("Last name", { exact: true });
  await fillNames(dialog, { firstName: "Ada", lastName: "Ωmega" });
  await dialog.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await dialog.getByLabel("Repeat password").fill(PASSWORD);
  await dialog.getByRole("button", { name: "Continue" }).click();
  await expect(dialog.getByRole("alert")).toHaveText(CHARACTERS);
  await expect(last).toHaveAttribute("aria-invalid", "true");
  await expect(last).toBeFocused();
  await expect(first).not.toHaveAttribute("aria-invalid", "true");
  await expect(dialog.getByLabel("Code", { exact: true })).toHaveCount(0);

  // Start took them, so only a rule that changed since refuses them at finish.
  api.replies[START] = { status: 200, json: { totpURI: TOTP_URI } };
  api.replies[FINISH] = nameRefused("firstName");
  await toCodeStep(dialog);
  await submitCode(dialog, "123456");
  await expect(dialog.getByRole("alert")).toHaveText(CHARACTERS);
  await expect(first).toHaveAttribute("aria-invalid", "true");
  await expect(first).toBeFocused();
  await expect(last).not.toHaveAttribute("aria-invalid", "true");
  expect(paths(api.sent)).toEqual([`POST ${CHECK}`, `POST ${START}`, `POST ${START}`, `POST ${FINISH}`]);
});

test("each password field has its own show button, named for it, that shows only its field; Tab goes First name, Last name, Password, its button, Repeat password, its button, Continue", async ({
  page,
}) => {
  await stubApi(page);
  const dialog = await openLink(page);
  const password = dialog.getByLabel("Password", { exact: true });
  const repeat = dialog.getByLabel("Repeat password");
  const showPassword = dialog.getByRole("button", { name: "Show password", exact: true });
  const showRepeat = dialog.getByRole("button", { name: "Show repeat password", exact: true });
  await expect(dialog.getByLabel("First name", { exact: true }), "the step starts on the first name").toBeFocused();
  await page.keyboard.press("Tab");
  await expect(dialog.getByLabel("Last name", { exact: true })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(password).toBeFocused();
  for (const [show, field] of [
    [showPassword, password],
    [showRepeat, repeat],
  ] as const) {
    await expect(show).toHaveAttribute("type", "button");
    await expect(show).toHaveAttribute("aria-controls", (await field.getAttribute("id")) ?? "");
  }
  for (const control of [showPassword, repeat, showRepeat, dialog.getByRole("button", { name: "Continue" })]) {
    await page.keyboard.press("Tab");
    await expect(control).toBeFocused();
  }

  await password.fill(PASSWORD);
  await repeat.fill(`${PASSWORD}!`);
  await showRepeat.click();
  await expectPasswordShown(dialog, "Repeat password", true);
  await expectPasswordShown(dialog, "Password", false);
  await expect(showRepeat).toBeFocused();
  await showPassword.press("Space");
  await expectPasswordShown(dialog, "Password", true);
  await expect(showPassword).toBeFocused();
  await expect(password).toHaveValue(PASSWORD);
  await expect(repeat).toHaveValue(`${PASSWORD}!`);
  expect(await fillHints(dialog), "the fill hints, but for the type").toEqual(PASSWORD_STEP_HINTS("text"));
  for (const field of [password, repeat]) {
    await expect(field).toHaveAttribute("spellcheck", "false");
    await expect(field).toHaveAttribute("autocorrect", "off");
    await expect(field).toHaveAttribute("autocapitalize", "none");
  }
  await expect(password, "the length rule still describes it").toHaveAccessibleDescription(LENGTH);
  expect(await pageHolds(page, PASSWORD), "shown passwords stay out of the markup").toBe(false);
});

test("Continue hides both passwords again; a mismatch still marks, focuses and selects the field to fix, and the next step starts hidden", async ({
  page,
}) => {
  const api = await stubApi(page, { [FINISH]: refused(400, "SETUP_NOT_STARTED") });
  const dialog = await openLink(page);
  await fillNames(dialog);
  const password = dialog.getByLabel("Password", { exact: true });
  const repeat = dialog.getByLabel("Repeat password");
  const showBoth = async () => {
    await dialog.getByRole("button", { name: "Show password", exact: true }).click();
    await dialog.getByRole("button", { name: "Show repeat password", exact: true }).click();
    await expectPasswordShown(dialog, "Password", true);
    await expectPasswordShown(dialog, "Repeat password", true);
  };
  await password.fill(PASSWORD);
  await repeat.fill(`${PASSWORD}!`);
  await showBoth();
  await dialog.getByRole("button", { name: "Continue" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("The passwords don't match.");
  await expectPasswordShown(dialog, "Password", false);
  await expectPasswordShown(dialog, "Repeat password", false);
  await expect(repeat).toHaveAttribute("aria-invalid", "true");
  await expect(repeat).toHaveAccessibleDescription("The passwords don't match.");
  await expect(repeat).toBeFocused();
  expect(await selection(repeat)).toEqual([0, PASSWORD.length + 1]);
  await expect(password).toHaveAccessibleDescription(`The passwords don't match. ${LENGTH}`);

  await repeat.fill(PASSWORD);
  await showBoth();
  await repeat.press("Enter");
  await expect(dialog.getByLabel("Code", { exact: true })).toBeFocused();
  await submitCode(dialog, "123456");
  await expect(dialog.getByRole("alert")).toHaveText("Start the setup again.");
  // The names it kept are filled in, so the step starts on Password.
  await expect(password).toBeFocused();
  await expect(dialog.getByLabel("First name", { exact: true })).toHaveValue(NAMES.firstName);
  await expectPasswordShown(dialog, "Password", false);
  await expectPasswordShown(dialog, "Repeat password", false);
  expect(api.sent.find((request) => request.path === FINISH)?.body).toEqual({
    token: TOKEN,
    password: PASSWORD,
    code: "123456",
    ...NAMES,
  });
});

test("closed with the passwords shown, the registration reopens with them hidden, and so does a new link opened over it", async ({
  page,
}) => {
  const api = await stubApi(page);
  const dialog = await openLink(page);
  const showPassword = dialog.getByRole("button", { name: "Show password", exact: true });
  await showPassword.click();
  await dialog.getByRole("button", { name: "Show repeat password", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL("/system");
  await page.goBack();
  await waitForSunPhase(page, "formed");
  await expect(dialog.getByLabel("First name", { exact: true })).toBeFocused();
  await expectPasswordShown(dialog, "Password", false);
  await expectPasswordShown(dialog, "Repeat password", false);

  await showPassword.click();
  api.replies[CHECK] = { status: 200, json: { email: "second@example.com" } };
  await page.evaluate(() => {
    location.hash = "#invite=zY9xW7vU5tS3rQ1pO9nM7lK5jI3hG1fE";
  });
  await expect(dialog.getByLabel("Email")).toHaveValue("second@example.com");
  await expectPasswordShown(dialog, "Password", false);
  await expectPasswordShown(dialog, "Repeat password", false);
});

test("the code step shows the note above the QR of the setup URI, the key in groups of 4, and a numeric one-time Code field", async ({
  page,
}) => {
  await stubApi(page);
  const dialog = await openLink(page);
  await toCodeStep(dialog);
  const note =
    "If your authenticator app has an entry for this email from a different QR code or key, such as an earlier try" +
    " or invite, delete it first: only this one works.";

  const qr = dialog.getByRole("img", { name: QR_LABEL });
  await expect(qr).toBeVisible();
  const drawn = qrDrawing(TOTP_URI);
  expect(await qr.getAttribute("viewBox")).toBe(drawn.viewBox);
  expect(await qr.locator("path").getAttribute("d"), "the QR encodes the setup URI").toBe(drawn.path);
  expect(await qr.locator("rect").evaluate((rect) => [rect.getAttribute("fill"), rect.getAttribute("width")])).toEqual([
    "#fff",
    String(drawn.side),
  ]);
  const box = await qr.boundingBox();
  expect(box?.width, "whole pixels per module").toBe(drawn.side * 4);
  expect(box?.height).toBe(drawn.side * 4);
  expect(await readQrShot(page, await qr.screenshot()), "a QR reader reads it").toBe(TOTP_URI);
  await expect(dialog.getByText("JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP", { exact: true })).toBeVisible();
  const shown = dialog.getByText(note, { exact: true });
  await expect(shown).toBeVisible();
  const [noteBox, qrBox] = [await shown.boundingBox(), await qr.boundingBox()];
  expect((noteBox?.y ?? Number.NaN) + (noteBox?.height ?? 0), "read before scanning").toBeLessThanOrEqual(qrBox?.y ?? Number.NaN);
  const code = dialog.getByLabel("Code", { exact: true });
  await expect(code, "focus on Code reads the steps before it").toHaveAccessibleDescription(
    `Scan this with your authenticator app, or type the setup key into it. ${note} Enter the 6-digit code from the app.`,
  );
  await expect(code).toHaveAttribute("autocomplete", "one-time-code");
  await expect(code).toHaveAttribute("inputmode", "numeric");
  await expect(code).toHaveValue("");
  await expect(dialog.getByLabel("Password", { exact: true })).toHaveCount(0);
});

test("a malformed code sends nothing; a wrong code, a 429, a busy invite and a failed write stay at the code step with their messages", async ({
  page,
}) => {
  const api = await stubApi(page);
  const dialog = await openLink(page);
  await toCodeStep(dialog);
  const code = dialog.getByLabel("Code", { exact: true });

  await submitCode(dialog, "12345");
  await expect(dialog.getByRole("alert")).toHaveText("Enter the 6-digit code from the app.");
  expect(paths(api.sent)).toEqual([`POST ${CHECK}`, `POST ${START}`]);

  for (const [reply, message] of [
    [refused(401, "INVALID_SETUP_CODE"), "Wrong code."],
    [
      { status: 429, json: { message: "Too many requests. Please try again later." }, headers: { "X-Retry-After": "42" } },
      "Too many tries. Try again in 42 seconds.",
    ],
    [refused(409, "INVITE_BUSY"), "This invite is busy in another tab. Try again."],
    [{ status: 503, json: { error: "Sign-in is not configured." } }, "Registration is unavailable."],
    [refused(500, "REGISTRATION_FAILED"), "Registration failed. Try again. If it fails again, open the invite link again."],
  ] as const) {
    api.replies[FINISH] = reply;
    await submitCode(dialog, "123 456");
    await expect(dialog.getByRole("alert")).toHaveText(message);
    await expect(code).toBeVisible();
    await expect(dialog.getByRole("img", { name: QR_LABEL })).toBeVisible();
  }
  await expect(code, "a wrong code marks the field").not.toHaveAttribute("aria-invalid", "true");
  api.replies[FINISH] = refused(401, "INVALID_SETUP_CODE");
  await submitCode(dialog, "654321");
  await expect(code).toHaveAttribute("aria-invalid", "true");
  await expect(code).toBeFocused();
  expect(api.sent.filter((request) => request.path === FINISH).map((request) => request.body)).toEqual(
    ["123456", "123456", "123456", "123456", "123456", "654321"].map((sentCode) => ({
      token: TOKEN,
      password: PASSWORD,
      code: sentCode,
      ...NAMES,
    })),
  );
});

test("one request at a time: a second Create account while finish is out sends nothing", async ({ page }) => {
  const api = await stubApi(page);
  const dialog = await openLink(page);
  await toCodeStep(dialog);
  const finish = await hold(page, `**${FINISH}`, { status: 200, json: { email: EMAIL, backupCodes: BACKUP_CODES } });
  await dialog.getByLabel("Code", { exact: true }).fill("123456");
  const submit = dialog.getByRole("button", { name: "Create account" });
  await submit.click();
  await expect(dialog.getByRole("status")).toHaveText("Creating your account…");
  await expect(submit).toHaveAttribute("aria-disabled", "true");
  // Playwright won't click an aria-disabled button, but a person can.
  await submit.dispatchEvent("click");
  await dialog.getByLabel("Code", { exact: true }).press("Enter");
  finish.release();
  await expect(dialog.getByText("Your account is ready.")).toBeVisible();
  expect(api.requests.filter((request) => request.url.endsWith(FINISH))).toHaveLength(1);
});

test("too many wrong codes ends the invite and drops the link: closed and reopened, it is the sign-in", async ({ page }) => {
  const api = await stubApi(page, { [FINISH]: refused(403, "TOO_MANY_SETUP_CODES") });
  const dialog = await openLink(page);
  await toCodeStep(dialog);
  await submitCode(dialog, "123456");
  await expect(dialog.getByRole("alert")).toHaveText("Too many wrong codes. This invite has ended. Ask for a new invite.");
  await expect(dialog.locator("input")).toHaveCount(0);
  await expect(dialog.getByRole("button")).toHaveText(["Sign in"]);
  await expect(dialog.getByRole("button", { name: "Sign in" })).toBeFocused();

  await page.keyboard.press("Escape");
  await expect(page).toHaveURL("/system");
  await page.goBack();
  await waitForSunPhase(page, "formed");
  await expect(page.getByRole("dialog", { name: "Sign in" }).getByLabel("Email")).toBeFocused();
  await expect(page.getByRole("dialog", { name: "Create account" })).toHaveCount(0);
  expect(paths(api.sent)).toEqual([`POST ${CHECK}`, `POST ${START}`, `POST ${FINISH}`]);
});

test("a code step answer that the password or the setup is wrong goes back to the password step", async ({ page }) => {
  const api = await stubApi(page, { [FINISH]: refused(400, "SETUP_NOT_STARTED") });
  const dialog = await openLink(page);
  await toCodeStep(dialog);
  await submitCode(dialog, "123456");
  await expect(dialog.getByRole("alert")).toHaveText("Start the setup again.");
  await expect(dialog.getByLabel("Password", { exact: true })).toBeFocused();
  await expect(dialog.getByLabel("Email")).toHaveValue(EMAIL);
  api.replies[FINISH] = { status: 200, json: { email: EMAIL, backupCodes: BACKUP_CODES } };
  await toCodeStep(dialog);
  await submitCode(dialog, "123456");
  await expect(dialog.getByText("Your account is ready.")).toBeVisible();
});

test("success shows the 10 backup codes once; Sign in then opens the sign-in with the email, and a member signs in", async ({
  page,
}) => {
  const api = await stubApi(page);
  const dialog = await openLink(page);
  await toCodeStep(dialog);
  await submitCode(dialog, "123456");

  await expect(dialog.getByText("Your account is ready.")).toBeVisible();
  const codes = dialog.getByRole("list", { name: "Backup codes" });
  await expect(codes, "focus starts on the codes, not on Sign in").toBeFocused();
  await expect(codes.getByRole("listitem")).toHaveText(BACKUP_CODES);
  await expect(dialog.getByText(KEEP_CODES)).toBeVisible();
  await expect(codes, "the codes and Sign in both say to save them").toHaveAccessibleDescription(KEEP_CODES);
  await expect(dialog.getByRole("button", { name: "Sign in" })).toHaveAccessibleDescription(KEEP_CODES);
  await expect(dialog.locator("input")).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect(codes, "Enter on the codes does nothing").toBeVisible();

  await expect(page).toHaveTitle(REGISTER_TITLE);
  await dialog.getByRole("button", { name: "Sign in" }).click();
  const form = page.getByRole("dialog", { name: "Sign in" });
  await expect(form.getByLabel("Email")).toHaveValue(EMAIL);
  await expect(form.getByLabel("Password")).toBeFocused();
  await expect(page.getByText(BACKUP_CODES[0])).toHaveCount(0);
  await expect(page, "the sign-in's title again").toHaveTitle("Sign in — Jason Kim");

  await form.getByLabel("Password").fill(PASSWORD);
  await form.getByRole("button", { name: "Sign in" }).click();
  api.replies["/api/me"] = { status: 200, json: { email: EMAIL, role: "member" } };
  await form.getByLabel("Code", { exact: true }).fill("123456");
  await form.getByRole("button", { name: "Verify" }).click();
  await expect(form.getByText("Signed in", { exact: true })).toBeVisible();
  await expect(form.getByText(EMAIL, { exact: true })).toBeVisible();
  await expect(form.getByText("Member", { exact: true })).toBeVisible();
  expect(paths(api.sent).slice(3)).toEqual(["POST /api/auth/sign-in/email", "POST /api/auth/two-factor/verify-totp"]);
});

test("closed at the code step, /sign-in opens there again with the same key and password, without the last message", async ({
  page,
}) => {
  const api = await stubApi(page, { [FINISH]: refused(401, "INVALID_SETUP_CODE") });
  const dialog = await openLink(page);
  await toCodeStep(dialog);
  await submitCode(dialog, "123456");
  await expect(dialog.getByRole("alert")).toHaveText("Wrong code.");

  await page.keyboard.press("Escape");
  await expect(page).toHaveURL("/system");
  await page.goBack();
  await waitForSunPhase(page, "formed");
  const code = dialog.getByLabel("Code", { exact: true });
  await expect(code).toBeFocused();
  await expect(code).not.toHaveAttribute("aria-invalid", "true");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(dialog.getByText("JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP", { exact: true })).toBeVisible();
  expect(paths(api.sent), "reopening sends nothing").toEqual([`POST ${CHECK}`, `POST ${START}`, `POST ${FINISH}`]);

  api.replies[FINISH] = { status: 200, json: { email: EMAIL, backupCodes: BACKUP_CODES } };
  await submitCode(dialog, "654321");
  await expect(dialog.getByRole("list", { name: "Backup codes" })).toBeFocused();
  expect(api.sent.slice(2).map((request) => request.body)).toEqual(
    ["123456", "654321"].map((sentCode) => ({ token: TOKEN, password: PASSWORD, code: sentCode, ...NAMES })),
  );
});

test("closed at the backup codes, /sign-in shows them again until their Sign in; then it is the sign-in", async ({ page }) => {
  const api = await stubApi(page);
  const dialog = await openLink(page);
  await toCodeStep(dialog);
  await submitCode(dialog, "123456");
  const codes = dialog.getByRole("list", { name: "Backup codes" });
  await expect(codes).toBeFocused();

  await page.keyboard.press("Escape");
  await expect(page).toHaveURL("/system");
  await expect(page).toHaveTitle("Solar System — Jason Kim");
  await page.goBack();
  await waitForSunPhase(page, "formed");
  await expect(codes, "the same codes, focused").toBeFocused();
  await expect(codes.getByRole("listitem")).toHaveText(BACKUP_CODES);
  await expect(page).toHaveTitle(REGISTER_TITLE);
  expect(await pageHolds(page, TOKEN)).toBe(false);

  await dialog.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("dialog", { name: "Sign in" }).getByLabel("Email")).toHaveValue(EMAIL);
  await page.keyboard.press("Escape");
  await page.goBack();
  await waitForSunPhase(page, "formed");
  await expect(page.getByRole("dialog", { name: "Sign in" }).getByLabel("Email")).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Create account" })).toHaveCount(0);
  await expect(page.getByText(BACKUP_CODES[0])).toHaveCount(0);
  expect(paths(api.sent), "reopening sends nothing").toEqual([`POST ${CHECK}`, `POST ${START}`, `POST ${FINISH}`]);
});

test("closed while Create account is still out, /sign-in shows the codes once it answers", async ({ page }) => {
  const api = await stubApi(page);
  const dialog = await openLink(page);
  await toCodeStep(dialog);
  const finish = await hold(page, `**${FINISH}`, { status: 200, json: { email: EMAIL, backupCodes: BACKUP_CODES } });
  await submitCode(dialog, "123456");
  await expect(dialog.getByRole("status")).toHaveText("Creating your account…");
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL("/system");
  // What the server answers once finish has used the invite.
  api.replies[CHECK] = refused(401, "INVALID_INVITE");
  const answered = page.waitForResponse(`**${FINISH}`);
  finish.release();
  await answered;

  await page.goBack();
  await waitForSunPhase(page, "formed");
  const codes = dialog.getByRole("list", { name: "Backup codes" });
  await expect(codes).toBeFocused();
  await expect(codes.getByRole("listitem")).toHaveText(BACKUP_CODES);
  expect(paths(api.sent), "reopened, it checks nothing").toEqual([`POST ${CHECK}`, `POST ${START}`]);
});

test("reopened while Create account is still out, the dialog shows it at the code step and shows the codes once it answers", async ({
  page,
}) => {
  const api = await stubApi(page);
  const dialog = await openLink(page);
  await toCodeStep(dialog);
  const finish = await hold(page, `**${FINISH}`, { status: 200, json: { email: EMAIL, backupCodes: BACKUP_CODES } });
  await submitCode(dialog, "123456");
  await expect(dialog.getByRole("status")).toHaveText("Creating your account…");
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL("/system");
  await page.goBack();
  await waitForSunPhase(page, "formed");
  await expect(dialog.getByLabel("Code", { exact: true })).toBeFocused();
  await expect(dialog.getByRole("status")).toHaveText("Creating your account…");
  await expect(dialog.getByRole("button", { name: "Create account" })).toHaveAttribute("aria-disabled", "true");

  finish.release();
  const codes = dialog.getByRole("list", { name: "Backup codes" });
  await expect(codes).toBeFocused();
  await expect(codes.getByRole("listitem")).toHaveText(BACKUP_CODES);
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  expect(paths(api.sent), "reopened, it sends nothing").toEqual([`POST ${CHECK}`, `POST ${START}`]);
});

test("reopened while Create account is still out, the dialog shows its answer, not the last try's message", async ({
  page,
}) => {
  const api = await stubApi(page, { [FINISH]: refused(401, "INVALID_SETUP_CODE") });
  const dialog = await openLink(page);
  await toCodeStep(dialog);
  await submitCode(dialog, "111111");
  await expect(dialog.getByRole("alert")).toHaveText("Wrong code.");
  const finish = await hold(page, `**${FINISH}`, { status: 503, json: { error: "Sign-in is not configured." } });
  await submitCode(dialog, "222222");
  await expect(dialog.getByRole("status")).toHaveText("Creating your account…");
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL("/system");
  await page.goBack();
  await waitForSunPhase(page, "formed");
  await expect(dialog.getByRole("status")).toHaveText("Creating your account…");
  await expect(dialog.getByRole("button", { name: "Create account" })).toHaveAttribute("aria-disabled", "true");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  const code = dialog.getByLabel("Code", { exact: true });
  await code.fill("333333");
  await code.press("Enter");

  finish.release();
  await expect(dialog.getByRole("alert")).toHaveText("Registration is unavailable.");
  await expect(code).not.toHaveAttribute("aria-invalid", "true");
  await expect(dialog.getByRole("status")).toHaveText("");
  const finishes = api.requests.filter((request) => request.url.endsWith(FINISH));
  expect(finishes.map((request) => JSON.parse(request.body ?? "{}").code)).toEqual(["111111", "222222"]);
});

test("reopened while Continue is still out, the dialog shows it setting up, then the code step, with the names and password sent before", async ({
  page,
}) => {
  const api = await stubApi(page);
  const dialog = await openLink(page);
  const start = await hold(page, `**${START}`, { status: 200, json: { totpURI: TOTP_URI } });
  await fillNames(dialog);
  await dialog.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await dialog.getByLabel("Repeat password").fill(PASSWORD);
  await dialog.getByRole("button", { name: "Continue" }).click();
  await expect(dialog.getByRole("status")).toHaveText("Setting up…");
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL("/system");
  await page.goBack();
  await waitForSunPhase(page, "formed");
  // Reopened, the step shows the names it sent, so it starts on the password, which it doesn't keep.
  await expect(dialog.getByLabel("Password", { exact: true })).toBeFocused();
  await expect(dialog.getByLabel("Password", { exact: true })).toHaveValue("");
  await expect(dialog.getByLabel("First name", { exact: true })).toHaveValue(NAMES.firstName);
  await expect(dialog.getByLabel("Last name", { exact: true })).toHaveValue(NAMES.lastName);
  await expect(dialog.getByRole("status")).toHaveText("Setting up…");
  await expect(dialog.getByRole("button", { name: "Continue" })).toHaveAttribute("aria-disabled", "true");
  // Typed while the first Continue is out, so it goes nowhere.
  await fillNames(dialog, { firstName: "Second", lastName: "Try" });
  await dialog.getByLabel("Password", { exact: true }).fill("second password 5678");
  await dialog.getByLabel("Repeat password").fill("second password 5678");
  await dialog.getByLabel("Repeat password").press("Enter");

  start.release();
  await expect(dialog.getByLabel("Code", { exact: true })).toBeFocused();
  await expect(dialog.getByText("JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("status")).toHaveText("");
  await submitCode(dialog, "123456");
  await expect(dialog.getByRole("list", { name: "Backup codes" })).toBeFocused();
  expect(api.requests.filter((request) => request.url.endsWith(START))).toHaveLength(1);
  expect(api.sent.filter((request) => request.path === FINISH).map((request) => request.body)).toEqual([
    { token: TOKEN, password: PASSWORD, code: "123456", ...NAMES },
  ]);
});

test("reopened while Continue is still out, a name the server refuses marks its field, which holds the name sent", async ({
  page,
}) => {
  const api = await stubApi(page);
  const dialog = await openLink(page);
  const first = dialog.getByLabel("First name", { exact: true });
  const last = dialog.getByLabel("Last name", { exact: true });
  const start = await hold(page, `**${START}`, nameRefused("lastName"));
  const sent = { firstName: "Ada", lastName: "Ωmega" };
  await fillNames(dialog, sent);
  await dialog.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await dialog.getByLabel("Repeat password").fill(PASSWORD);
  await dialog.getByRole("button", { name: "Continue" }).click();
  await expect(dialog.getByRole("status")).toHaveText("Setting up…");
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL("/system");
  await page.goBack();
  await waitForSunPhase(page, "formed");
  await expect(dialog.getByRole("status")).toHaveText("Setting up…");
  await expect(last).toHaveValue(sent.lastName);

  start.release();
  await expect(dialog.getByRole("alert")).toHaveText(CHARACTERS);
  await expect(last).toHaveAttribute("aria-invalid", "true");
  await expect(last, "the name the refusal was for").toHaveValue(sent.lastName);
  await expect(last).toHaveAccessibleDescription(CHARACTERS);
  await expect(first).not.toHaveAttribute("aria-invalid", "true");
  await expect(first).toHaveValue(sent.firstName);
  await expect(dialog.getByLabel("Code", { exact: true })).toHaveCount(0);
  const starts = api.requests.filter((request) => request.url.endsWith(START));
  expect(starts.map((request) => JSON.parse(request.body ?? "{}"))).toEqual([{ token: TOKEN, ...sent }]);
});

test("reopened while Try again is still out, the dialog shows it checking, then its answer", async ({ page }) => {
  const api = await stubApi(page, { [CHECK]: { status: 503, json: { error: "Sign-in is not configured." } } });
  const dialog = await openLink(page);
  await expect(dialog.getByRole("alert")).toHaveText("Registration is unavailable.");
  const retry = await hold(page, `**${CHECK}`, { status: 200, json: { email: EMAIL } });
  await dialog.getByRole("button", { name: "Try again" }).click();
  await expect(dialog.getByRole("status")).toHaveText("Checking the invite…");
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL("/system");
  await page.goBack();
  await waitForSunPhase(page, "formed");
  const again = dialog.getByRole("button", { name: "Try again" });
  await expect(again).toBeFocused();
  await expect(dialog.getByRole("status")).toHaveText("Checking the invite…");
  await expect(again).toHaveAttribute("aria-disabled", "true");
  await expect(dialog.getByRole("alert")).toHaveCount(0);

  retry.release();
  await expect(dialog.getByLabel("First name", { exact: true })).toBeFocused();
  const checks = api.requests.filter((request) => request.url.endsWith(CHECK));
  expect(checks, "reopened, it checks nothing more").toHaveLength(2);
});

test("after a Create account with no answer, a used-up invite says the account may exist, and Sign in fills in the email", async ({
  page,
}) => {
  const api = await stubApi(page);
  const dialog = await openLink(page);
  await toCodeStep(dialog);
  await page.route(`**${FINISH}`, (route) => route.abort("connectionreset"), { times: 1 });
  await submitCode(dialog, "123456");
  await expect(dialog.getByRole("alert")).toHaveText("Registration is unavailable.");
  api.replies[FINISH] = refused(401, "INVALID_INVITE");
  await submitCode(dialog, "123456");
  await expect(dialog.getByRole("alert")).toHaveText(
    "Your last try may have created your account. Try signing in. " +
      "Its backup codes weren't shown: to get new ones, delete the account in Settings, then ask for a new invite.",
  );
  await expect(dialog.getByRole("button")).toHaveText(["Sign in"]);
  await expect(dialog.getByRole("button", { name: "Sign in" })).toBeFocused();
  await page.keyboard.press("Enter");
  const form = page.getByRole("dialog", { name: "Sign in" });
  await expect(form.getByLabel("Email")).toHaveValue(EMAIL);
  await expect(form.getByLabel("Password")).toBeFocused();
});

test("with another account signed in on this browser, the registration's Sign in still opens the form with the new email", async ({
  page,
}) => {
  const api = await stubApi(page, { "/api/me": { status: 200, json: { email: "owner@example.com", role: "owner" } } });
  const dialog = await openLink(page);
  await toCodeStep(dialog);
  await submitCode(dialog, "123456");
  await dialog.getByRole("button", { name: "Sign in" }).click();
  const form = page.getByRole("dialog", { name: "Sign in" });
  await expect(form.getByLabel("Email")).toHaveValue(EMAIL);
  await expect(form.getByLabel("Password")).toBeFocused();
  await expect(page.getByText("owner@example.com")).toHaveCount(0);
  expect(api.requests.filter((request) => request.url.endsWith("/api/me")), "no session check").toEqual([]);
});

test("Copy key copies the setup key without its spaces and says so, or says to type it", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await stubApi(page);
  const dialog = await openLink(page);
  await toCodeStep(dialog);
  const copy = dialog.getByRole("button", { name: "Copy key" });
  await copy.click();
  await expect(dialog.getByRole("status")).toHaveText("Setup key copied.");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(SECRET);
  await page.evaluate(() => {
    navigator.clipboard.writeText = () => Promise.reject(new DOMException("Denied", "NotAllowedError"));
  });
  await copy.click();
  await expect(dialog.getByRole("status")).toHaveText("Couldn't copy the key. Type it instead.");
  await submitCode(dialog, "123456");
  await expect(dialog.getByText("Your account is ready.")).toBeVisible();
  await expect(dialog.getByRole("status")).toHaveText("");
});

for (const [code, status, message] of [
  ["INVALID_INVITE", 401, INVALID_INVITE],
  ["ALREADY_REGISTERED", 409, "An account already exists for this email."],
] as const) {
  test(`a check answered ${code} says so, shows no fields, and offers Sign in`, async ({ page }) => {
    const api = await stubApi(page, { [CHECK]: refused(status, code) });
    const dialog = await openLink(page);
    await expect(dialog.getByRole("alert")).toHaveText(message);
    await expect(dialog.locator("input")).toHaveCount(0);
    await expect(dialog.getByRole("button")).toHaveText(["Sign in"]);
    await expect(dialog.getByRole("button", { name: "Sign in" })).toBeFocused();
    await dialog.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByRole("dialog", { name: "Sign in" }).getByLabel("Email")).toBeFocused();
    expect(paths(api.sent)).toEqual([`POST ${CHECK}`]);
  });
}

test("a check that fails says registration is unavailable and offers Try again, which keeps focus and can still work", async ({
  page,
}) => {
  const api = await stubApi(page, { [CHECK]: { status: 503, json: { error: "Sign-in is not configured." } } });
  const dialog = await openLink(page);
  await expect(dialog.getByRole("alert")).toHaveText("Registration is unavailable.");
  const again = dialog.getByRole("button", { name: "Try again" });
  await expect(again).toBeFocused();
  const retry = await hold(page, `**${CHECK}`, { status: 503, json: { error: "Sign-in is not configured." } });
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("status")).toHaveText("Checking the invite…");
  await expect(again, "drawn while the retry is out").toBeFocused();
  await expect(again).toHaveAttribute("aria-disabled", "true");
  retry.release();
  await expect(dialog.getByRole("alert")).toHaveText("Registration is unavailable.");
  await expect(again, "a second failure leaves focus on Try again").toBeFocused();
  await page.unroute(`**${CHECK}`);
  api.replies[CHECK] = { status: 200, json: { email: EMAIL } };
  await page.keyboard.press("Enter");
  await expect(dialog.getByLabel("First name", { exact: true })).toBeFocused();
  expect(api.requests.filter((request) => request.url.endsWith(CHECK))).toHaveLength(3);
});

test("a check that fails after the dialog shows puts focus on Try again", async ({ page }) => {
  await stubApi(page);
  const check = await hold(page, `**${CHECK}`, { status: 503, json: { error: "Sign-in is not configured." } });
  const dialog = await openLink(page);
  await expect(dialog.getByRole("status")).toHaveText("Checking the invite…");
  check.release();
  await expect(dialog.getByRole("alert")).toHaveText("Registration is unavailable.");
  await expect(dialog.getByRole("button", { name: "Try again" })).toBeFocused();
});

test("a reload drops the token and shows the sign-in form; opening the link again works", async ({ page }) => {
  const api = await stubApi(page);
  let dialog = await openLink(page);
  await expect(dialog.getByLabel("First name", { exact: true })).toBeFocused();
  await page.reload();
  await waitForSunPhase(page, "formed");
  await expect(page.getByRole("dialog", { name: "Sign in" }).getByLabel("Email")).toBeFocused();
  await expect(page.getByRole("dialog", { name: "Create account" })).toHaveCount(0);
  expect(paths(api.sent)).toEqual([`POST ${CHECK}`]);

  dialog = await openLink(page);
  await expect(dialog.getByLabel("First name", { exact: true })).toBeFocused();
  expect(paths(api.sent)).toEqual([`POST ${CHECK}`, `POST ${CHECK}`]);
});

test("a link opened over the sign-in, which only changes the fragment, starts the registration and leaves the address bar", async ({
  page,
}) => {
  const api = await stubApi(page);
  await page.goto("/sign-in");
  await waitForSunPhase(page, "formed");
  await expect(page.getByRole("dialog", { name: "Sign in" }).getByLabel("Email")).toBeFocused();
  await page.evaluate((token) => {
    location.hash = `#invite=${token}`;
  }, TOKEN);
  const dialog = page.getByRole("dialog", { name: "Create account" });
  await expect(dialog.getByLabel("Email")).toHaveValue(EMAIL);
  await expect(page).toHaveURL("/sign-in");
  expect(await pageHolds(page, TOKEN)).toBe(false);
  expect(paths(api.sent)).toEqual([`POST ${CHECK}`]);
});

test("a new link opened over an open or an ended registration starts again with the new invite", async ({ page }) => {
  const OTHER = "zY9xW7vU5tS3rQ1pO9nM7lK5jI3hG1fE";
  const api = await stubApi(page);
  const dialog = await openLink(page);
  await expect(dialog.getByLabel("First name", { exact: true })).toBeFocused();
  const openOver = async (token: string) => {
    await page.evaluate((link) => {
      location.hash = `#invite=${link}`;
    }, token);
  };

  api.replies[CHECK] = { status: 200, json: { email: "second@example.com" } };
  await openOver(OTHER);
  await expect(dialog.getByLabel("Email")).toHaveValue("second@example.com");
  await expect(dialog.getByLabel("First name", { exact: true })).toBeFocused();
  await expect(page).toHaveURL("/sign-in");

  api.replies[START] = refused(401, "INVALID_INVITE");
  await fillNames(dialog);
  await dialog.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await dialog.getByLabel("Repeat password").fill(PASSWORD);
  await dialog.getByRole("button", { name: "Continue" }).click();
  await expect(dialog.getByRole("alert")).toHaveText(INVALID_INVITE);

  api.replies[CHECK] = { status: 200, json: { email: EMAIL } };
  api.replies[START] = { status: 200, json: { totpURI: TOTP_URI } };
  await openOver(TOKEN);
  await toCodeStep(dialog);
  await submitCode(dialog, "123456");
  await expect(dialog.getByText("Your account is ready.")).toBeVisible();
  expect(api.sent.map((request) => [request.path, (request.body as { token: string }).token])).toEqual([
    [CHECK, TOKEN],
    [CHECK, OTHER],
    [START, OTHER],
    [CHECK, TOKEN],
    [START, TOKEN],
    [FINISH, TOKEN],
  ]);
  expect(await pageHolds(page, OTHER)).toBe(false);
});

test("a damaged invite link at /sign-in says so, offers Sign in and sends nothing", async ({ page }) => {
  const api = await stubApi(page);
  for (const link of [`/sign-in#invite=${TOKEN.slice(1)}`, `/sign-in/#invite=${TOKEN}!`, "/sign-in#invite="]) {
    const dialog = await openLink(page, link);
    await expect(page, link).toHaveURL("/sign-in");
    await expect(dialog.getByRole("alert"), link).toHaveText(
      "This invite link is damaged. Open the whole link again, exactly as it was sent, or ask for a new invite.",
    );
    await expect(dialog.getByRole("button"), link).toHaveText(["Sign in"]);
    await expect(dialog.getByRole("button", { name: "Sign in" }), link).toBeFocused();
    expect(await pageHolds(page, TOKEN.slice(1)), link).toBe(false);
  }
  await page.getByRole("dialog", { name: "Create account" }).getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("dialog", { name: "Sign in" }).getByLabel("Email")).toBeFocused();
  expect(api.sent).toEqual([]);
});

test("an invite fragment anywhere but /sign-in leaves the URL and starts nothing, even once the sun opens /sign-in", async ({
  page,
}) => {
  const api = await stubApi(page);
  for (const [link, url] of [
    [`/#invite=${TOKEN}`, "/"],
    [`/system#invite=${TOKEN}`, "/system"],
  ] as const) {
    await page.goto(link);
    await expect(page, link).toHaveURL(url);
    expect(await pageHolds(page, TOKEN), link).toBe(false);
  }
  await waitForArrival(page, "overview");
  await clickSun(page);
  await waitForSunPhase(page, "formed");
  await expect(page.getByRole("dialog", { name: "Sign in" }).getByLabel("Email")).toBeFocused();
  expect(api.sent).toEqual([]);
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("each step stacks across the bottom with touch-sized fields, and the QR fits", async ({ page }) => {
    await stubApi(page);
    const dialog = await openLink(page);
    await expect(dialog.getByLabel("First name", { exact: true })).toBeFocused();
    await expectStacked(page, dialog);
    await expectTouchSized(dialog);
    await expectNormalLetterSpacing(dialog);
    await toCodeStep(dialog);
    await expectTouchSized(dialog);
    const qr = dialog.getByRole("img", { name: QR_LABEL });
    const box = await qr.boundingBox();
    expect((box?.x ?? -1) >= 0 && (box?.x ?? 0) + (box?.width ?? 0) <= 390, "inside the screen").toBe(true);
    expect(await readQrShot(page, await qr.screenshot()), "a QR reader reads it").toBe(TOTP_URI);
  });
});

test.describe("sideways phone", () => {
  test.use({ viewport: { width: 568, height: 320 }, isMobile: true, hasTouch: true });

  test("the QR narrows with the column, stays square inside the screen, and still reads", async ({ page }) => {
    await stubApi(page);
    const dialog = await openLink(page);
    await toCodeStep(dialog);
    const qr = dialog.getByRole("img", { name: QR_LABEL });
    await qr.scrollIntoViewIfNeeded();
    const box = await qr.boundingBox();
    const side = qrDrawing(TOTP_URI).side * 4;
    expect(box?.width ?? side, "narrowed").toBeLessThan(side);
    expect(Math.abs((box?.width ?? 0) - (box?.height ?? -1)), "square").toBeLessThan(1);
    expect((box?.x ?? -1) >= 0 && (box?.x ?? 0) + (box?.width ?? 0) <= 568, "inside the screen").toBe(true);
    expect(await readQrShot(page, await qr.screenshot()), "a QR reader reads it").toBe(TOTP_URI);
  });

  test("the backup codes fit the column, each on one line", async ({ page }) => {
    await stubApi(page);
    const dialog = await openLink(page);
    await toCodeStep(dialog);
    await submitCode(dialog, "123456");
    const items = dialog.getByRole("list", { name: "Backup codes" }).getByRole("listitem");
    await expect(items).toHaveText(BACKUP_CODES);
    const column = await dialog.getByRole("button", { name: "Sign in" }).boundingBox();
    const boxes = await items.evaluateAll((elements) =>
      elements.map((element) => {
        const text = document.createRange();
        text.selectNodeContents(element);
        const { left, right } = text.getBoundingClientRect();
        const { height } = element.getBoundingClientRect();
        return { left, right, height, line: Number.parseFloat(getComputedStyle(element).lineHeight) };
      }),
    );
    const [left, right] = [column?.x ?? Number.NaN, (column?.x ?? 0) + (column?.width ?? 0)];
    for (const [i, box] of boxes.entries()) {
      expect(box.height, `${BACKUP_CODES[i]} on one line`).toBeLessThanOrEqual(box.line);
      expect(box.left >= left && box.right <= right, `${BACKUP_CODES[i]} inside the column`).toBe(true);
    }
  });
});
