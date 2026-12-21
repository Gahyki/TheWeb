import { expect, test } from "@playwright/test";
import { waitForSunPhase } from "../helpers";
import { APP, newMember } from "./accounts";
import { expectLanding, openAccount, signIn } from "./appHost";

// Playwright's own test, not appHost's: its page.route() stubs would turn off the HTTP cache this checks.
test("after Sign out, the browser has kept no copy of the landing, so it goes through the gate", async ({ page }) => {
  await page.setExtraHTTPHeaders({ "x-forwarded-for": "192.0.2.10" });
  const member = await newMember();
  await page.goto(`${APP}/sign-in`);
  await waitForSunPhase(page, "formed");
  await signIn(page, member);
  await expectLanding(page, member, "Member");
  await page.reload();
  await expectLanding(page, member, "Member");

  await (await openAccount(page)).getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(`${APP}/sign-in`);
  // force-cache takes any copy the browser kept. Not followed: the CSP upgrades the redirect to https, which isn't served here.
  const kept = await page.evaluate(async (url) => (await fetch(url, { cache: "force-cache", redirect: "manual" })).type, `${APP}/`);
  expect(kept).toBe("opaqueredirect");
});
