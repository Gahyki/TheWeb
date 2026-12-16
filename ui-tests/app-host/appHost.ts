import { expect, type Page } from "@playwright/test";
import { totpCode } from "../../tests/helpers/totp";
import { test as base } from "../fixtures";
import { type Account, APP, type Invite } from "./accounts";

let clients = 0;

/**
 * The UI fixtures, with each test its own client address: every request reaches the API through
 * one proxy, and Better Auth's per-IP limits would otherwise share one bucket across tests.
 */
export const test = base.extend<{ clientAddress: string }>({
  clientAddress: [
    async ({ page }, use, testInfo) => {
      clients += 1;
      const address = `10.${testInfo.workerIndex % 256}.${clients % 256}.1`;
      await page.setExtraHTTPHeaders({ "x-forwarded-for": address });
      await use(address);
    },
    { auto: true },
  ],
});

/** Password, then a TOTP code, on the app host's /void. */
export async function signIn(page: Page, account: Account) {
  const form = page.getByRole("dialog", { name: "Sign in" });
  await form.getByLabel("Email").fill(account.email);
  await form.getByLabel("Password").fill(account.password);
  await form.getByRole("button", { name: "Sign in" }).click();
  await form.getByLabel("Code", { exact: true }).fill(totpCode(account.totpURI));
  await form.getByRole("button", { name: "Verify" }).click();
}

/** The sandbox's home, showing `account`. */
export async function expectSandbox(page: Page, account: Account, role: "Owner" | "Member") {
  await expect(page).toHaveURL(`${APP}/`);
  await expect(page.getByRole("heading", { name: "Sandbox" })).toBeVisible();
  await expect(page.getByText(account.email, { exact: true })).toBeVisible();
  await expect(page.getByText(role, { exact: true })).toBeVisible();
}

/** Registers `invite` in its open "Create account" dialog, up to the backup codes; returns the setup key. */
export async function register(page: Page, invite: Invite, password: string) {
  const dialog = page.getByRole("dialog", { name: "Create account" });
  await expect(dialog.getByLabel("Email")).toHaveValue(invite.email);
  await dialog.getByLabel("Password", { exact: true }).fill(password);
  await dialog.getByLabel("Repeat password").fill(password);
  await dialog.getByRole("button", { name: "Continue" }).click();
  const key = (await dialog.getByText(/^(?:[A-Z2-7]{4} )+[A-Z2-7]{1,4}$/).textContent()) ?? "";
  await dialog.getByLabel("Code", { exact: true }).fill(totpCode(key));
  await dialog.getByRole("button", { name: "Create account" }).click();
  await expect(dialog.getByRole("list", { name: "Backup codes" }).getByRole("listitem")).toHaveCount(10);
  return key;
}
