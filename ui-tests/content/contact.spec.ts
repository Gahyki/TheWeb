import { expect, type Page, type Route, test } from "@playwright/test";
import { expectNormalLetterSpacing, systemColor } from "../helpers";

const MESSAGE = "A thoughtful message with plenty of length to pass validation.";
const DEFAULT_ERROR = "The contact form is unavailable right now. Please try again later.";

/** Deep-link to the contact section and fill the form. */
async function fillContactForm(page: Page, message = MESSAGE) {
  await page.goto("/contact");
  await expect(page.locator('input[name="name"]')).toBeVisible({ timeout: 15_000 });
  await page.locator('input[name="name"]').fill("Ada Lovelace");
  await page.locator('input[name="email"]').fill("ada@example.com");
  await page.locator('textarea[name="message"]').fill(message);
}

test.beforeEach(async ({ page }) => {
  // Every section mounts in the continuous page; keep the GitHub panel's
  // fetch hermetic.
  await page.route("**/api/github", (route) =>
    route.fulfill({ json: { repos: [], contributions: null } }),
  );
  await page.route("**/api/age", (route) => route.fulfill({ json: { age: 26 } }));
});

test.describe("contact form submission", () => {
  test("an accepted submission shows the success status and clears the form", async ({ page }) => {
    await page.route("**/api/contact", (route) =>
      route.fulfill({
        status: 202,
        contentType: "application/json",
        body: JSON.stringify({ status: "accepted" }),
      }),
    );
    await fillContactForm(page);
    await page.getByRole("button", { name: "Send message" }).click();

    await expect(page.getByRole("status")).toHaveText("Thanks, your message was sent.");
    await expect(page.locator('input[name="name"]')).toHaveValue("");
    await expect(page.locator('input[name="email"]')).toHaveValue("");
    await expect(page.locator('textarea[name="message"]')).toHaveValue("");
  });

  test("a multi-line message posts as LF-only JSON, one send at a time", async ({ page }) => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/contact", async (route) => {
      await held;
      await route.fulfill({ status: 202, json: { status: "accepted" } });
    });
    // Chromium's FormData already gives LF; feed CRLF so the client's own
    // strip is what gets tested.
    await page.addInitScript(() => {
      const get = FormData.prototype.get;
      FormData.prototype.get = function (this: FormData, name: string) {
        const value = get.call(this, name);
        return typeof value === "string" ? value.replace(/\n/g, "\r\n") : value;
      };
    });
    await fillContactForm(page, "Line one is long enough.\nLine two.");
    const sent = page.waitForRequest("**/api/contact");
    const submit = page.locator('[data-section="sun"] button[type="submit"]');
    await submit.click();

    const request = await sent;
    expect(request.method()).toBe("POST");
    expect(await request.headerValue("content-type")).toBe("application/json");
    expect(request.postDataJSON()).toEqual({
      name: "Ada Lovelace",
      email: "ada@example.com",
      message: "Line one is long enough.\nLine two.",
    });
    await expect(submit).toHaveText("Sending…");
    await expect(submit).toBeDisabled();

    release();
    await expect(page.getByRole("status")).toHaveText("Thanks, your message was sent.");
    await expect(submit).toHaveText("Send message");
    await expect(submit).toBeEnabled();
  });

  for (const [failure, reply] of [
    ["a network failure", (route: Route) => route.abort("failed")],
    [
      "a non-JSON 502",
      (route: Route) =>
        route.fulfill({ status: 502, contentType: "text/html", body: "<h1>Bad gateway</h1>" }),
    ],
  ] as const) {
    test(`${failure} shows the generic error and keeps the draft`, async ({ page }) => {
      await page.route("**/api/contact", reply);
      await fillContactForm(page);
      await page.getByRole("button", { name: "Send message" }).click();

      await expect(page.getByRole("alert")).toHaveText(DEFAULT_ERROR);
      await expect(page.getByRole("button", { name: "Send message" })).toBeEnabled();
      await expect(page.locator('input[name="name"]')).toHaveValue("Ada Lovelace");
      await expect(page.locator('input[name="email"]')).toHaveValue("ada@example.com");
      await expect(page.locator('textarea[name="message"]')).toHaveValue(MESSAGE);
    });
  }

  test("a field validation error surfaces and preserves the typed message", async ({ page }) => {
    await page.route("**/api/contact", (route) =>
      route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({ error: "Please enter a valid email address.", field: "email" }),
      }),
    );
    await fillContactForm(page);
    await page.getByRole("button", { name: "Send message" }).click();

    await expect(page.getByRole("alert")).toHaveText("Please enter a valid email address.");
    await expect(page.locator('textarea[name="message"]')).toHaveValue(MESSAGE);
    const email = page.locator('input[name="email"]');
    await expect(email).toHaveAttribute("aria-invalid", "true");
    await expect(email).toBeFocused();
  });

  test("a non-ASCII message error marks and focuses the message field", async ({ page }) => {
    const error = "Messages can only use English letters, numbers, and basic punctuation.";
    await page.route("**/api/contact", (route) =>
      route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({ error, field: "message" }),
      }),
    );
    await fillContactForm(page);
    await page.getByRole("button", { name: "Send message" }).click();

    await expect(page.getByRole("alert")).toHaveText(error);
    const messageField = page.locator('textarea[name="message"]');
    await expect(messageField).toHaveValue(MESSAGE);
    await expect(messageField).toHaveAttribute("aria-invalid", "true");
    await expect(messageField).toBeFocused();
    await expect(page.locator('input[name="email"]')).not.toHaveAttribute("aria-invalid", "true");
  });

  test("a name format error marks and focuses the name field", async ({ page }) => {
    const error = "Names can only use letters (accents are fine), numbers, and basic punctuation.";
    await page.route("**/api/contact", (route) =>
      route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({ error, field: "name" }),
      }),
    );
    await fillContactForm(page);
    await page.getByRole("button", { name: "Send message" }).click();

    await expect(page.getByRole("alert")).toHaveText(error);
    const nameField = page.locator('input[name="name"]');
    await expect(nameField).toHaveAttribute("aria-invalid", "true");
    await expect(nameField).toBeFocused();
    await expect(page.locator('textarea[name="message"]')).toHaveValue(MESSAGE);
  });

  test("an unconfigured delivery backend surfaces the server error", async ({ page }) => {
    await page.route("**/api/contact", (route) =>
      route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "Contact delivery is not configured yet." }),
      }),
    );
    await fillContactForm(page);
    await page.getByRole("button", { name: "Send message" }).click();

    await expect(page.getByRole("alert")).toHaveText("Contact delivery is not configured yet.");
  });

  test("the browser blocks a send with empty fields or a too-short message", async ({ page }) => {
    const posts: unknown[] = [];
    await page.route("**/api/contact", (route) => {
      posts.push(route.request().postDataJSON());
      return route.fulfill({ status: 202, json: { status: "accepted" } });
    });
    // The submit and invalid events each click fires, in order.
    await page.addInitScript(() => {
      const events: string[] = [];
      (window as unknown as { __formEvents: string[] }).__formEvents = events;
      document.addEventListener("submit", () => events.push("submit"), true);
      const onInvalid = (event: Event) => events.push(`invalid ${(event.target as Element).getAttribute("name")}`);
      document.addEventListener("invalid", onInvalid, true);
    });
    const send = async () => {
      await page.getByRole("button", { name: "Send message" }).click();
      return page.evaluate(() => (window as unknown as { __formEvents: string[] }).__formEvents.splice(0));
    };

    await page.goto("/contact");
    await expect(page.locator('input[name="name"]')).toBeVisible({ timeout: 15_000 });
    expect(await send(), "empty").toEqual(["invalid name", "invalid email", "invalid message"]);
    await expect(page.locator('input[name="name"]')).toBeFocused();

    await fillContactForm(page, "too short");
    expect(await send(), "too short").toEqual(["invalid message"]);
    await expect(page.locator('textarea[name="message"]')).toBeFocused();

    await page.locator('textarea[name="message"]').fill(MESSAGE);
    expect(await send(), "filled").toEqual(["submit"]);
    await expect(page.getByRole("status")).toHaveText("Thanks, your message was sent.");
    expect(posts, "posts").toEqual([{ name: "Ada Lovelace", email: "ada@example.com", message: MESSAGE }]);
  });
});

test("typed text in the fields has normal letter-spacing, not the label's tracking", async ({ page }) => {
  await page.goto("/contact");
  const form = page.locator('[data-section="sun"] form');
  await expect(form.locator('input[name="name"]')).toBeVisible({ timeout: 15_000 });
  await expectNormalLetterSpacing(form);
});

test.describe("the Send button", () => {
  async function openSend(page: Page) {
    await page.goto("/contact");
    const send = page.getByRole("button", { name: "Send message" });
    await expect(send).toBeVisible({ timeout: 15_000 });
    return send;
  }

  test("keeps a focus outline under forced colors", async ({ page }) => {
    await page.emulateMedia({ forcedColors: "active" });
    const send = await openSend(page);
    await send.focus();
    await expect(send).toHaveCSS("outline-style", "solid");
  });

  test("dims while disabled, except under forced colors, where its GrayText stays at full strength", async ({
    page,
  }) => {
    const send = await openSend(page);
    await expect(send).toHaveCSS("opacity", "1");
    await send.evaluate((button) => button.setAttribute("disabled", ""));
    await expect(send).toHaveCSS("opacity", "0.4");
    await page.emulateMedia({ forcedColors: "active" });
    await expect(send).toHaveCSS("opacity", "1");
    const gray = await systemColor(page, "GrayText");
    await expect(send).toHaveCSS("color", gray);
    await expect(send).toHaveCSS("border-top-color", gray);
  });
});
