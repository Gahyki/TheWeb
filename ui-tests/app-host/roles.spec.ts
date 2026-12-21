import { expect } from "@playwright/test";
import type { AccountRole } from "../../src/contract/registration";
import { waitForSunPhase } from "../helpers";
import { APP, newMember, newPremium, readOwner } from "./accounts";
import { ARCHIVE, accountTab, expectLanding, NO_APPS, NO_NAMES, openAccount, signIn, test } from "./appHost";

const OWNER_SCRIPTS = "The owner account is removed with the owner scripts.";

const ROLES = {
  // The owner is shared by every worker: its test only looks.
  owner: { who: "the owner", role: "Owner", menu: [ARCHIVE], accountOf: async () => ({ ...readOwner(), ...NO_NAMES }) },
  premium: { who: "a premium account", role: "Premium", menu: [ARCHIVE], accountOf: newPremium },
  member: { who: "a member", role: "Member", menu: [], accountOf: newMember },
} as const satisfies Record<AccountRole, unknown>;

for (const { who, role, menu, accountOf } of Object.values(ROLES)) {
  const apps = menu.length > 0 ? "the Archive card as the only link and no line for no apps" : "the line for no apps and no link";
  const settings = role === "Owner" ? "no Delete account in Settings, only the line that the owner scripts remove it" : "Delete account in Settings";
  test(`${who} signs in and sees ${apps}, ${role} in the Account panel and ${settings}; /api/me's menu is ${menu.length > 0 ? "that card" : "empty"}`, async ({
    page,
  }) => {
    const account = await accountOf();
    await page.goto(`${APP}/sign-in`);
    await waitForSunPhase(page, "formed");
    await signIn(page, account);
    await expectLanding(page, account, role);
    await expect(page.getByRole("link"), "the cards are the page's only links").toHaveCount(menu.length);
    if (menu.length > 0) {
      await expect(page.getByText(NO_APPS, { exact: true })).toHaveCount(0);
    }
    const me = await page.evaluate(async () => (await fetch("/api/me")).json());
    expect(me.menu, "/api/me's menu").toEqual(menu);

    const panel = await openAccount(page);
    await expect(panel.getByText(role, { exact: true })).toBeVisible();
    await accountTab(panel, "Settings").click();
    const [remove, ownerScripts] = [
      panel.getByRole("button", { name: "Delete account", exact: true }),
      panel.getByText(OWNER_SCRIPTS, { exact: true }),
    ];
    const [shown, absent] = role === "Owner" ? [ownerScripts, remove] : [remove, ownerScripts];
    await expect(shown).toBeVisible();
    await expect(absent).toHaveCount(0);
  });
}
