import { expect } from "@playwright/test";
import { test } from "../fixtures";
import { expectContentShown } from "../helpers";

test.describe("solar system navigation", () => {
  test("the root path lands on Home with tab navigation and no page errors", async ({ page }) => {
    await page.goto("/");
    const nav = page.getByRole("navigation", { name: "Sections" });
    await expect(nav.getByText("Home", { exact: true })).toHaveAttribute("aria-current", "page");
    await expect(nav.getByText("Experience", { exact: true })).toBeVisible();
    await expect(page.locator("canvas")).toBeVisible();
    await expect(page.locator('[data-section="earth"]')).toBeInViewport();
  });

  test("the solar-system overview lives at /system", async ({ page }) => {
    await page.goto("/system");
    await expect(page.locator("canvas")).toBeVisible();
    await expect(page.locator("[data-scroll-root]")).toHaveCount(0);
    await expect(
      page.getByRole("navigation", { name: "Sections" }).getByText("Home", { exact: true }),
    ).not.toHaveAttribute("aria-current", "page");
  });

  test("every section round-trips from the overview", async ({ page }) => {
    test.setTimeout(90_000);
    const sections: Array<{ label: string; path: string; section: string }> = [
      { label: "Home", path: "/", section: "earth" },
      { label: "Experience", path: "/experience", section: "saturn" },
      { label: "How I Think", path: "/thinking", section: "jupiter" },
      { label: "GitHub", path: "/github", section: "mars" },
      { label: "Contact", path: "/contact", section: "sun" },
    ];
    await page.goto("/system");
    const nav = page.getByRole("navigation", { name: "Sections" });

    for (const { label, path, section } of sections) {
      // Overview → section flight completes: URL and content land.
      await nav.getByText(label, { exact: true }).click();
      await expect(page).toHaveURL(path, { timeout: 10_000 });
      await expectContentShown(page, section);

      // Section → overview flight completes and tears the scroller down.
      await page.getByRole("button", { name: /to system/ }).click();
      await expect(page).toHaveURL("/system", { timeout: 10_000 });
      await expect(page.locator("[data-scroll-root]")).toHaveCount(0, { timeout: 10_000 });
    }
  });

  test("a non-adjacent tab click flies directly to its planet", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator('[data-section="earth"]')).toBeInViewport();

    // Home → GitHub skips Experience and How I Think: the URL moves in one
    // step and the journey still lands with content.
    await page.getByRole("navigation", { name: "Sections" }).getByText("GitHub", { exact: true }).click();
    await expect(page).toHaveURL("/github");
    await expect(page.locator('[data-section="mars"]')).toBeInViewport({ timeout: 10_000 });
  });

  test("tabs navigate to sections and Escape goes to the overview", async ({ page }) => {
    await page.goto("/");
    const nav = page.getByRole("navigation", { name: "Sections" });

    await nav.getByText("Experience", { exact: true }).click();
    await expect(page).toHaveURL("/experience");
    await expect(page.getByText("Experience & education")).toBeInViewport({ timeout: 10_000 });

    await page.keyboard.press("Escape");
    await expect(page).toHaveURL("/system");
  });

  test("continuous scrolling flows into the next section", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator('[data-section="earth"]')).toBeInViewport();
    const entries = await page.evaluate(() => history.length);

    // Scroll like a visitor: repeated wheel ticks over the page center.
    await page.mouse.move(640, 360);
    await expect
      .poll(
        async () => {
          if (new URL(page.url()).pathname === "/") {
            await page.mouse.wheel(0, 400);
          }
          return new URL(page.url()).pathname;
        },
        { timeout: 10_000 },
      )
      .toBe("/experience");
    expect(await page.evaluate(() => history.length), "scrolling adds no history entry").toBe(entries);
    await expect(page.locator('[data-section="saturn"]')).toBeInViewport();
  });

  test("browser back and forward move through visited sections", async ({ page }) => {
    await page.goto("/");
    const nav = page.getByRole("navigation", { name: "Sections" });
    // The URL updates natively on history traversal, so each step must also
    // assert a store-derived signal (the active tab) — otherwise this spec
    // passes even with a dead popstate handler.
    const activeTab = (label: string) =>
      expect(nav.getByText(label, { exact: true })).toHaveAttribute("aria-current", "page", {
        timeout: 10_000,
      });

    await nav.getByText("Experience", { exact: true }).click();
    await expect(page).toHaveURL("/experience", { timeout: 10_000 });
    await nav.getByText("GitHub", { exact: true }).click();
    await expect(page).toHaveURL("/github", { timeout: 10_000 });

    await page.goBack();
    await expect(page).toHaveURL("/experience", { timeout: 10_000 });
    await activeTab("Experience");
    await page.goBack();
    await expect(page).toHaveURL("/", { timeout: 10_000 });
    await activeTab("Home");
    await expect(nav.getByText("Experience", { exact: true })).not.toHaveAttribute(
      "aria-current",
      "page",
    );
    await page.goForward();
    await expect(page).toHaveURL("/experience", { timeout: 10_000 });
    await activeTab("Experience");
  });

  test("deep links land on the section", async ({ page }) => {
    await page.goto("/thinking");
    await expect(page.getByText("A point of view")).toBeInViewport({ timeout: 10_000 });
    await expect(
      page.getByRole("navigation", { name: "Sections" }).getByText("How I Think"),
    ).toHaveAttribute("aria-current", "page");
    // The planet name is a scene sprite, never DOM text in the panel.
    await expect(page.locator('[data-section="jupiter"]')).not.toContainText("Jupiter");
  });

  test("non-canonical deep links are rewritten in place", async ({ page }) => {
    // Each goto adds one entry; a push instead of a replace would add two.
    await page.goto("/thinking");
    const entries = await page.evaluate(() => history.length);

    await page.goto("/thinking/");
    await expect(page).toHaveURL("/thinking");
    expect(await page.evaluate(() => history.length), "/thinking/ rewritten in place").toBe(entries + 1);

    await page.goto("/home");
    await expect(page).toHaveURL("/");
    expect(await page.evaluate(() => history.length), "/home rewritten in place").toBe(entries + 2);
    await expect(
      page.getByRole("navigation", { name: "Sections" }).getByText("Home", { exact: true }),
    ).toHaveAttribute("aria-current", "page");
  });

  test("escape inside the contact form does not navigate away", async ({ page }) => {
    await page.goto("/contact");
    const message = page.locator('textarea[name="message"]');
    await expect(message).toBeVisible({ timeout: 10_000 });
    await message.fill("draft message that must survive", { timeout: 15_000 });
    await message.press("Escape");
    await expect(page).toHaveURL("/contact");
    await expect(message).toHaveValue("draft message that must survive");
  });

  test("switching tabs lands at the top of the target section", async ({ page }) => {
    // Desktop size: no scroll snapping, and a section is taller than the
    // screen, so a scroll can rest partway into it.
    await page.goto("/experience");
    const scroller = page.locator("[data-scroll-root]");
    const saturn = page.locator('[data-section="saturn"]');
    const saturnTop = async () => Math.round((await saturn.boundingBox())?.y ?? Number.NaN);
    await expect(saturn).toBeInViewport();

    // Read partway into the section, then leave and come back.
    await scroller.evaluate((element) => element.scrollBy(0, 300));
    await expect.poll(saturnTop, "partway into Experience").toBe(-300);
    const nav = page.getByRole("navigation", { name: "Sections" });
    await nav.getByText("How I Think", { exact: true }).click();
    await expect(page).toHaveURL("/thinking");
    await nav.getByText("Experience", { exact: true }).click();
    await expect(page).toHaveURL("/experience");

    await expect.poll(saturnTop, "back at the top of Experience").toBe(0);
  });
});
