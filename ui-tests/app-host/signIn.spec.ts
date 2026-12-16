import { readdirSync } from "node:fs";
import { expect, type Page } from "@playwright/test";
import vercel from "../../vercel.json" with { type: "json" };
import { SANDBOX_CSP } from "../../server/appGate";
import { waitForSunPhase } from "../helpers";
import { APP, newMember, PREVIEW_PORT, readOwner, SITE } from "./accounts";
import { documentLoads, expectLanding, expectSandbox, signIn, test } from "./appHost";

type Violation = { directive: string; blocked: string };

const DEPLOYED_CSP = vercel.headers
  .flatMap((rule) => rule.headers)
  .find((header) => header.key === "Content-Security-Policy")?.value;

/** CSP violations on every page the test opens, and the origin of every request. */
async function watch(page: Page) {
  const violations: Violation[] = [];
  const origins = new Set<string>();
  page.on("request", (request) => origins.add(new URL(request.url()).origin));
  await page.exposeFunction("__reportCsp", (violation: Violation) => violations.push(violation));
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) =>
      (window as unknown as { __reportCsp: (violation: Violation) => void }).__reportCsp({
        directive: event.violatedDirective,
        blocked: event.blockedURI,
      }),
    );
  });
  return { violations, origins };
}

async function openVoid(page: Page) {
  const response = await page.goto(`${APP}/void`);
  await waitForSunPhase(page, "formed");
  return response;
}

test("signed out, the landing and every sandbox path end at /void, and none of their files is sent", async ({ page, request }) => {
  await page.goto(`${APP}/`);
  await expect(page).toHaveURL(`${APP}/void`);
  await expect(page.getByRole("dialog", { name: "Sign in" }).getByLabel("Email")).toBeVisible();

  // Node may not resolve *.localhost, so these go to the preview's address with the app host named.
  const assets = readdirSync(new URL("../../build/sandbox/sandbox-assets/", import.meta.url));
  expect(assets.length).toBeGreaterThan(0);
  for (const path of ["/", "/index.html", "/sandbox", "/nope", ...assets.map((name) => `/sandbox-assets/${name}`)]) {
    const response = await request.get(`http://127.0.0.1:${PREVIEW_PORT}${path}`, {
      headers: { host: `app.localhost:${PREVIEW_PORT}` },
      maxRedirects: 0,
    });
    expect(response.status(), path).toBe(302);
    expect(response.headers().location, path).toBe("/void");
    expect(await response.text(), path).toBe("");
  }
});

for (const [who, role] of [
  ["owner", "Owner"],
  ["member", "Member"],
] as const) {
  test(`the ${who} signs in at /void, lands on the landing, opens the sandbox from its menu, and Sign out ends it`, async ({
    page,
  }) => {
    const account = who === "owner" ? readOwner() : await newMember();
    const { violations, origins } = await watch(page);
    const voidResponse = await openVoid(page);
    expect(voidResponse?.headers()["content-security-policy"]).toBe(DEPLOYED_CSP);
    const voidPage = await voidResponse?.text();

    await signIn(page, account);
    await expectLanding(page, account, role);

    // Loaded through the gate, the landing is the same page as /void, under the same CSP.
    const landing = await page.reload();
    expect(await landing?.text()).toBe(voidPage);
    expect(landing?.headers()["content-security-policy"]).toBe(DEPLOYED_CSP);
    expect(landing?.headers()["cache-control"]).toBe("no-store");
    expect(landing?.headers()["x-robots-tag"]).toBe("noindex");
    await expectLanding(page, account, role);

    const sandbox = page.waitForResponse(`${APP}/sandbox`);
    await page.getByRole("navigation", { name: "Menu" }).getByRole("link", { name: "Sandbox" }).click();
    await expectSandbox(page, account, role);
    expect((await sandbox).headers()["content-security-policy"]).toBe(SANDBOX_CSP);

    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(`${APP}/void`);
    await waitForSunPhase(page, "formed");
    await expect(page.getByRole("dialog", { name: "Sign in" }).getByLabel("Email")).toBeVisible();
    for (const path of ["/", "/sandbox"]) {
      await page.goto(`${APP}${path}`);
      await expect(page, path).toHaveURL(`${APP}/void`);
    }

    expect(violations, "CSP violations").toEqual([]);
    expect([...origins], "requests stay on the app host").toEqual([APP]);
  });
}

test("signed in, /void shows the landing in its place, in the same page, and the resume's pages go to the site", async ({ page }) => {
  const member = await newMember();
  await page.goto(`${SITE}/experience`);
  await openVoid(page);
  await signIn(page, member);
  await expectLanding(page, member, "Member");
  // The landing takes /void's history entry; left behind, a signed-in /void would send Back on to the landing.
  await page.goBack();
  await expect(page).toHaveURL(`${SITE}/experience`);
  const loads = documentLoads(page);
  await openVoid(page);
  await expectLanding(page, member, "Member");
  expect(loads, "one page load").toEqual([`${APP}/void`]);
  await page.goto(`${APP}/system`);
  await expect(page).toHaveURL(`${SITE}/system`);
});
