import { expect, type Page } from "@playwright/test";
import type { MenuItem } from "../../src/contract/registration";
import { bottomOf, waitForSunPhase } from "../helpers";
import { type Account, APP, type Names, newMember, newPremium, readOwner } from "./accounts";
import { ARCHIVE, appsHeading, boxOf, cards, expectLanding, NO_APPS, NO_NAMES, openAccount, signIn, test } from "./appHost";

type Role = Parameters<typeof expectLanding>[2];

/** Password, then a code, at /sign-in, up to `account`'s landing. */
async function signInAs(page: Page, account: Account & (Names | typeof NO_NAMES), role: Role) {
  await page.goto(`${APP}/sign-in`);
  await waitForSunPhase(page, "formed");
  await signIn(page, account);
  await expectLanding(page, account, role);
}

/** The cards as the page shows them: each link's address, title and line. */
const shownCards = (page: Page) =>
  cards(page)
    .getByRole("link")
    .evaluateAll((links) =>
      links.map((link) => {
        const textOf = (id: string | null) => document.getElementById(id ?? "")?.textContent;
        return {
          href: link.getAttribute("href"),
          label: textOf(link.getAttribute("aria-labelledby")),
          description: textOf(link.getAttribute("aria-describedby")),
        };
      }),
    );

/** /api/me's menu is `menu` and what the page shows, the Account panel shows `role`, and /sandbox is the gate's 404. */
async function expectSignedIn(page: Page, role: Role, menu: readonly MenuItem[]) {
  const me = await page.evaluate(async () => (await fetch("/api/me")).json());
  expect(me.menu, "/api/me's menu").toEqual(menu);
  expect(await shownCards(page), "the cards, as /api/me's menu").toEqual(me.menu);
  await expect((await openAccount(page)).getByText(role, { exact: true })).toBeVisible();
  const sandbox = await page.goto(`${APP}/sandbox`);
  expect(sandbox?.status()).toBe(404);
  expect(await sandbox?.text()).toBe("Not found.");
}

/** The Archive card is the only card (expectLanding checks its link), and no line says there are no apps. */
async function expectArchiveOnly(page: Page) {
  await expect(cards(page).getByRole("link")).toHaveCount(1);
  await expect(page.getByText(NO_APPS, { exact: true })).toHaveCount(0);
}

test("the owner signs in and sees the Archive card alone, no line for no apps, and Owner in the Account panel; /api/me's menu is that card, and /sandbox is not found", async ({
  page,
}) => {
  // The owner is shared by every worker: this test only looks.
  await signInAs(page, { ...readOwner(), ...NO_NAMES }, "Owner");
  await expectArchiveOnly(page);
  await expectSignedIn(page, "Owner", [ARCHIVE]);
});

test("a premium account signs in and sees the Archive card alone, no line for no apps, and Premium in the Account panel; /api/me's menu is that card, and /sandbox is not found", async ({
  page,
}) => {
  await signInAs(page, await newPremium(), "Premium");
  await expectArchiveOnly(page);
  await expectSignedIn(page, "Premium", [ARCHIVE]);
});

test("a member signs in and sees no card and no link, the line for no apps under the Apps heading, where focus starts, and Member in the Account panel; /api/me's menu is empty, and /sandbox is not found", async ({
  page,
}) => {
  await signInAs(page, await newMember(), "Member");
  const [heading, none] = [appsHeading(page), page.getByText(NO_APPS, { exact: true })];
  await expect(heading).toBeFocused();
  await expect(page.getByRole("link")).toHaveCount(0);
  expect((await boxOf(none)).y, "under the heading").toBeGreaterThan(await bottomOf(heading));
  await expectSignedIn(page, "Member", []);
});
