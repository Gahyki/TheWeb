import { expect } from "@playwright/test";
import { test } from "../fixtures";
import { expectSectionShown } from "../helpers";

test.describe("degraded mode without WebGL", () => {
  test.beforeEach(async ({ context }) => {
    await context.addInitScript(() => {
      const originalGetContext = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, contextId: string, options?: unknown) {
        if (/^(experimental-)?webgl2?$/.test(contextId)) {
          return null;
        }
        return originalGetContext.call(this, contextId, options);
      } as typeof HTMLCanvasElement.prototype.getContext;
    });
  });

  test("scene failure is contained and overlay navigation still works", async ({ page }) => {
    await page.goto("/");
    await expect(
      page.getByText("This browser can’t render the 3D system — the sections above still work."),
    ).toBeVisible();
    await expect(page.locator("canvas")).toHaveCount(0);

    const nav = page.getByRole("navigation", { name: "Sections" });
    await nav.getByText("Experience", { exact: true }).click();
    await expect(page).toHaveURL("/experience");
    await expect(page.getByText("Experience & education")).toBeInViewport({ timeout: 10_000 });
    await expectSectionShown(page, "saturn");

    await page.keyboard.press("Escape");
    await expect(page).toHaveURL("/system");
  });

  test("the black hole's URL lands on the plain overview, without history or the sign-in", async ({ page }) => {
    await page.goto("/system");
    const entries = await page.evaluate(() => history.length);
    // Records added nodes, so a dialog mounted and removed in one task still counts.
    await page.addInitScript(() => {
      const w = window as unknown as { __dialogSeen?: boolean };
      new MutationObserver((records) => {
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (node instanceof Element && (node.matches('[role="dialog"]') || node.querySelector('[role="dialog"]'))) {
              w.__dialogSeen = true;
            }
          }
        }
      }).observe(document, { childList: true, subtree: true });
    });
    await page.goto("/sign-in");
    await expect(page.locator("canvas")).toHaveCount(0);
    await expect(page).toHaveURL("/system");
    await expect(page).toHaveTitle("Solar System — Jason Kim");
    expect(await page.evaluate(() => history.length)).toBe(entries + 1);
    await expect(page.getByRole("button", { name: /to system/ })).toHaveCSS("pointer-events", "none");
    const dialogSeen = await page.evaluate(() => (window as unknown as { __dialogSeen?: boolean }).__dialogSeen);
    expect(dialogSeen ?? false, "the sign-in mounted").toBe(false);
  });

  test("Back onto the black hole's URL corrects it to the overview", async ({ page }) => {
    await page.goto("/system");
    await expect(page.locator("canvas")).toHaveCount(0);
    await page.evaluate(() => {
      history.pushState({}, "", "/sign-in");
      history.pushState({}, "", "/system");
    });
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          window.addEventListener("popstate", () => resolve(), { once: true });
          history.back();
        }),
    );
    await expect(page).toHaveURL("/system");
    await expect(page).toHaveTitle("Solar System — Jason Kim");
  });

  test("Enter activates the focused tab, not the unseen overview highlight", async ({ page }) => {
    await page.goto("/system");
    await expect(page.locator("canvas")).toHaveCount(0);
    const nav = page.getByRole("navigation", { name: "Sections" });
    await nav.getByText("Experience", { exact: true }).click();
    await expect(page).toHaveURL("/experience");
    await page.keyboard.press("Escape");
    await expect(page).toHaveURL("/system");
    await expect(nav.getByText("Experience", { exact: true })).toBeFocused();

    // Without a scene the highlight is invisible, so Enter must not follow it.
    for (let i = 0; i < 3; i += 1) {
      await page.keyboard.press("ArrowRight");
    }
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL("/experience");
  });
});
