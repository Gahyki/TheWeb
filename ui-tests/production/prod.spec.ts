import { expect, test } from "@playwright/test";
import { deployedCsp, type Violation, waitForArrival, waitForSunPhase, watchCsp } from "../helpers";

/**
 * Production smoke (the "prod" project): the built bundle under
 * `vite preview`, which serves vercel.json's headers and proxies /api to the
 * real API.
 */

/** The prod project's host, 127.0.0.1, is neither of the pair's. */
const DEPLOYED_CSP = deployedCsp("http://127.0.0.1");

let errors: string[] = [];
let violations: Violation[] = [];

test.beforeEach(async ({ page }) => {
  errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  violations = await watchCsp(page);
  // The real route would call GitHub.
  await page.route("**/api/github", (route) =>
    route.fulfill({ json: { repos: [], contributions: null } }),
  );
});

test.afterEach(() => {
  expect(violations, "CSP violations").toEqual([]);
  expect(errors, "page errors").toEqual([]);
});

test("the home page loads the vendor chunks and renders under the deployed CSP", async ({
  page,
}) => {
  const served = new Map<string, number>();
  page.on("response", (response) =>
    served.set(new URL(response.url()).pathname, response.status()),
  );

  const response = await page.goto("/");
  expect(DEPLOYED_CSP).toBeTruthy();
  expect(response?.headers()["content-security-policy"]).toBe(DEPLOYED_CSP);
  await waitForArrival(page, "earth");

  // Said before the stylesheet, so a frame drawn before it is dark, never white.
  const scheme = await page.evaluate(() => {
    const head = [...document.head.children];
    const meta = head.findIndex((element) => element.matches('meta[name="color-scheme"][content="dark"]'));
    const sample = document.createElement("div");
    sample.style.backgroundColor = "Canvas";
    document.body.append(sample);
    const canvas = getComputedStyle(sample).backgroundColor;
    sample.remove();
    return { meta, stylesheet: head.findIndex((element) => element.matches('link[rel="stylesheet"]')), canvas };
  });
  expect(scheme.meta, "the color-scheme meta").toBeGreaterThanOrEqual(0);
  expect(scheme.meta, "the color-scheme meta, before the stylesheet").toBeLessThan(scheme.stylesheet);
  expect(scheme.canvas, "the browser's own page color").toBe("rgb(18, 18, 18)");

  const modules = await page
    .locator('script[type="module"], link[rel="modulepreload"]')
    .evaluateAll((elements) =>
      elements.map(
        (element) =>
          new URL((element as HTMLScriptElement).src || (element as HTMLLinkElement).href)
            .pathname,
      ),
    );
  for (const chunk of ["react-vendor", "three-vendor", "vendor"]) {
    const path = modules.find((module) => module.startsWith(`/assets/${chunk}-`));
    expect(path, chunk).toBeDefined();
    expect(served.get(path as string), chunk).toBe(200);
  }
});

for (const [path, view] of [
  ["/system", "overview"],
  ["/thinking", "jupiter"],
] as const) {
  test(`the ${path} deep link renders its view`, async ({ page }) => {
    await page.goto(path);
    await waitForArrival(page, view);
  });
}

// The CSP header is checked on / above; vite preview serves /sign-in the same
// index.html with the same headers. Here afterEach checks the sign-in for CSP
// violations and page errors.
test("/sign-in opens the sign-in under the deployed CSP", async ({ page }) => {
  await page.goto("/sign-in");
  await waitForSunPhase(page, "formed");
  await expect(page.getByRole("dialog", { name: "Sign in" }).getByLabel("Email")).toBeFocused();
  await expect(page).toHaveURL("/sign-in");
});

test("the contact form's POST reaches the real API through the preview proxy", async ({
  page,
}) => {
  await page.goto("/contact");
  await expect(page.locator('input[name="name"]')).toBeVisible({ timeout: 15_000 });
  await page.locator('input[name="name"]').fill("Ada Lovelace");
  await page.locator('input[name="email"]').fill("ada@example.com");
  // Non-ASCII fails the API's validation, so nothing sends even where SMTP
  // is configured.
  await page.locator('textarea[name="message"]').fill("Ünïcödé never passes validation.");
  const reply = page.waitForResponse("**/api/contact");
  await page.getByRole("button", { name: "Send message" }).click();

  // Whatever the API answers (today a 403 for the preview's origin), the
  // form shows it.
  const response = await reply;
  expect(response.ok()).toBe(false);
  expect(response.headers()["content-type"]).toContain("application/json");
  const { error } = await response.json();
  expect(typeof error).toBe("string");
  await expect(page.getByRole("alert")).toHaveText(error);
});
