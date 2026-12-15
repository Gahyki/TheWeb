import { expect, test } from "@playwright/test";
import vercel from "../../vercel.json" with { type: "json" };
import { qrDrawing } from "../../src/ui/signIn/qrPath";
import { lightOf, readQrShot, waitForSunPhase } from "../helpers";

/** The registration's QR in the built bundle, under vercel.json's headers (the "prod" project); the API is stubbed. */

type Violation = { directive: string; blocked: string };

const DEPLOYED_CSP = vercel.headers
  .flatMap((rule) => rule.headers)
  .find((header) => header.key === "Content-Security-Policy")?.value;
const TOKEN = "aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dE";
const EMAIL = "member@example.com";
const PASSWORD = "correct horse battery 42";
const TOTP_URI =
  "otpauth://totp/www.example.com-2026-12-15T0500Z:member%40example.com?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=www.example.com-2026-12-15T0500Z&digits=6&period=30";

test("the registration draws its QR under the deployed CSP, from the page alone, with no CSP errors", async ({ page }) => {
  const errors: string[] = [];
  const consoleErrors: string[] = [];
  const origins = new Set<string>();
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") {
      consoleErrors.push(message.text());
    }
  });
  page.on("request", (request) => origins.add(new URL(request.url()).origin));
  await page.addInitScript(() => {
    const violations: Violation[] = [];
    (window as unknown as { __csp: Violation[] }).__csp = violations;
    document.addEventListener("securitypolicyviolation", (event) =>
      violations.push({ directive: event.violatedDirective, blocked: event.blockedURI }),
    );
  });
  await page.route("**/api/github", (route) => route.fulfill({ json: { repos: [], contributions: null } }));
  await page.route("**/api/me", (route) => route.fulfill({ status: 401, json: { error: "Sign in to continue.", code: "signed_out" } }));
  await page.route("**/api/auth/register/check", (route) =>
    route.fulfill({ json: { email: EMAIL, expiresAt: "2026-12-22T05:00:00.000Z" } }),
  );
  await page.route("**/api/auth/register/start", (route) => route.fulfill({ json: { totpURI: TOTP_URI } }));

  const response = await page.goto(`/void#invite=${TOKEN}`);
  expect(DEPLOYED_CSP).toBeTruthy();
  expect(response?.headers()["content-security-policy"]).toBe(DEPLOYED_CSP);
  await waitForSunPhase(page, "formed");
  await expect(page).toHaveURL("/void");
  const dialog = page.getByRole("dialog", { name: "Create account" });
  await dialog.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await dialog.getByLabel("Repeat password").fill(PASSWORD);
  await dialog.getByRole("button", { name: "Continue" }).click();

  const qr = dialog.getByRole("img", { name: "QR code for your authenticator app" });
  await expect(qr).toBeVisible();
  expect(await qr.locator("path").getAttribute("d")).toBe(qrDrawing(TOTP_URI).path);
  const shot = await qr.screenshot();
  const box = await qr.boundingBox();
  const { lit } = await lightOf(page, shot, 128);
  const pixels = (box?.width ?? 0) * (box?.height ?? 0);
  // Drawn black on white: light border and light modules, about half the code dark.
  expect(lit / pixels, "share of light pixels").toBeGreaterThan(0.45);
  expect(lit / pixels, "share of light pixels").toBeLessThan(0.85);
  expect(await readQrShot(page, shot), "a QR reader reads the setup URI off the screen").toBe(TOTP_URI);

  expect(await page.evaluate(() => (window as unknown as { __csp: Violation[] }).__csp), "CSP violations").toEqual([]);
  expect(consoleErrors.filter((message) => /Content Security Policy/i.test(message)), "CSP console errors").toEqual([]);
  expect(errors, "page errors").toEqual([]);
  expect([...origins], "requests stay on the page's origin").toEqual([new URL(page.url()).origin]);
});
