import { expect, type Locator, type Page, type TestInfo } from "@playwright/test";
import { totpCode } from "../../tests/helpers/totp";
import { test as base, testWithoutStubs as baseWithoutStubs } from "../fixtures";
import { expectSeen } from "../helpers";
import { type Account, APP, type Invite } from "./accounts";

let clients = 0;

/**
 * Gives each test its own client address: every request reaches the API through one proxy, and
 * Better Auth's per-IP limits would otherwise share one bucket across tests.
 */
async function clientAddress({ page }: { page: Page }, use: (address: string) => Promise<void>, testInfo: TestInfo) {
  clients += 1;
  const address = `10.${testInfo.workerIndex % 256}.${clients % 256}.1`;
  await page.setExtraHTTPHeaders({ "x-forwarded-for": address });
  await use(address);
}

/** The UI fixtures, with each test its own client address. */
export const test = base.extend<{ clientAddress: string }>({ clientAddress: [clientAddress, { auto: true }] });

/** That test without the fixtures' API stubs, whose page.route() turns off the HTTP cache. */
export const testWithoutStubs = baseWithoutStubs.extend<{ clientAddress: string }>({ clientAddress: [clientAddress, { auto: true }] });

/** For a URL change that waits out a transition: CI's software WebGL plays it about 6x slow. */
export const AFTER_TRANSITION = { timeout: 30_000 };

/** Password, then a TOTP code, on the app host's /sign-in. */
export async function signIn(page: Page, account: Account) {
  const form = page.getByRole("dialog", { name: "Sign in" });
  await form.getByLabel("Email").fill(account.email);
  await form.getByLabel("Password").fill(account.password);
  await form.getByRole("button", { name: "Sign in" }).click();
  await form.getByLabel("Code", { exact: true }).fill(totpCode(account.totpURI));
  await form.getByRole("button", { name: "Verify" }).click();
}

/** The landing's cards: a nav of links named by its "Apps" heading. */
export const cards = (page: Page) => page.getByRole("navigation", { name: "Apps" });

/** The cards' heading, the landing's title, where focus starts. */
export const appsHeading = (page: Page) => page.getByRole("heading", { name: "Apps", level: 1 });

/** The card titled `title`, a link named by it. */
export const card = (page: Page, title: string) => cards(page).getByRole("link", { name: title, exact: true });

/** The Sandbox card's line. */
export const SANDBOX_LINE = "A starter page for experiments.";

/** Where `part` is drawn. */
export async function boxOf(part: Locator) {
  const box = await part.boundingBox();
  expect(box, `${part} drawn`).not.toBeNull();
  return box ?? { x: 0, y: 0, width: 0, height: 0 };
}

/** The landing's Account button, at the top right. */
export const accountButton = (page: Page) => page.getByRole("button", { name: "Account", exact: true });

/** The panel the Account button shows: who is signed in, and Sign out. */
export const accountPanel = (page: Page) => page.getByRole("region", { name: "Account" });

/** The account panel, shown or not, by the id its button controls. */
export async function accountPanelOf(page: Page) {
  return page.locator(`[id="${await accountButton(page).getAttribute("aria-controls")}"]`);
}

/** Opens the account panel with a click on its button. */
export async function openAccount(page: Page) {
  await accountButton(page).click();
  await expect(accountButton(page)).toHaveAttribute("aria-expanded", "true");
  await expect(accountPanel(page)).toBeVisible();
  return accountPanel(page);
}

/** The landing at "/": the Account button, with `account` behind it, the cards, and none of the resume's chrome. */
export async function expectLanding(page: Page, account: Pick<Account, "email">, role: "Owner" | "Premium" | "Member") {
  await expect(page).toHaveURL(`${APP}/`);
  const button = accountButton(page);
  await expect(button).toBeVisible();
  await expect(button).toHaveAttribute("aria-expanded", "false");
  const panel = await accountPanelOf(page);
  await expect(panel, "the account, hidden until its button opens it").toBeHidden();
  for (const text of ["Signed in", account.email, role]) {
    await expect(panel.getByText(text, { exact: true }), text).toBeAttached();
  }
  await expect(panel.getByRole("button", { name: "Sign out", includeHidden: true })).toBeAttached();
  // No dialog: the cards' column is the page.
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const signedIn = page.getByRole("status").filter({ hasText: /^Signed in\.$/ });
  await expect(signedIn).toHaveCount(1);
  expect((await signedIn.boundingBox())?.width, "its live line, for screen readers only").toBeLessThanOrEqual(1);
  await expect(appsHeading(page)).toBeVisible();
  const apps = cards(page);
  await expect(apps.getByRole("listitem")).toHaveCount(1);
  const sandbox = apps.getByRole("link");
  await expect(sandbox).toHaveAccessibleName("Sandbox");
  await expect(sandbox).toHaveAccessibleDescription(SANDBOX_LINE);
  await expect(sandbox).toHaveAttribute("href", "/sandbox");
  const [title, line] = [sandbox.getByText("Sandbox", { exact: true }), sandbox.getByText(SANDBOX_LINE, { exact: true })];
  await expect(title).toBeVisible();
  await expect(line).toBeVisible();
  await expectSeen(title, line, button);
  // The Apps nav alone: neither the resume's tabs nor a menu.
  await expect(page.getByRole("navigation")).toHaveCount(1);
  await expect(page.locator("[data-closer]")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "gahyki" })).toHaveAttribute("aria-current", "page");
  await expect(page).toHaveTitle("Gahyki");
}

/** The sandbox at /sandbox, showing `account`. */
export async function expectSandbox(page: Page, account: Pick<Account, "email">, role: "Owner" | "Premium" | "Member") {
  await expect(page).toHaveURL(`${APP}/sandbox`);
  await expect(page.getByRole("heading", { name: "Sandbox" })).toBeVisible();
  await expect(page.getByText(account.email, { exact: true })).toBeVisible();
  await expect(page.getByText(role, { exact: true })).toBeVisible();
}

/** Marks this document, so a later check tells whether the page was loaded again. */
export const markDocument = (page: Page) => page.evaluate(() => Object.assign(window, { __sameDocument: true }));
export const sameDocument = (page: Page) =>
  page.evaluate(() => (window as unknown as { __sameDocument?: boolean }).__sameDocument === true);

/** A 204 for `url` leaves the page in place, as if it went on and the back/forward cache kept it; returns whether it was asked for. */
export async function keep(page: Page, url: string) {
  let asked = false;
  await page.route(url, (route) => {
    if (!route.request().isNavigationRequest()) {
      return route.continue();
    }
    asked = true;
    return route.fulfill({ status: 204 });
  });
  return () => asked;
}

/** Every page the tab loads from now on. */
export function documentLoads(page: Page) {
  const loads: string[] = [];
  page.on("request", (request) => {
    if (request.resourceType() === "document" && request.frame() === page.mainFrame()) {
      loads.push(request.url());
    }
  });
  return loads;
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

/** What the app host's hold tells screen readers. */
export const CHECKING = "Checking sign-in…";

/** The text a screen reader can reach: Chromium's accessibility tree, which leaves out what is inert or hidden. */
export async function readableText(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  const { nodes } = await cdp.send("Accessibility.getFullAXTree");
  await cdp.detach();
  return nodes.filter((node) => !node.ignored && node.role?.value === "StaticText").map((node) => node.name?.value);
}

/**
 * From the next page load on, notes each time CHECKING shows: "later" when set in a status line already
 * on the page, which screen readers read out; "with" when it came with its line. checkingShown() reads them.
 */
export const recordChecking = (page: Page) =>
  page.addInitScript((text) => {
    const shown: string[] = [];
    Object.assign(window, { __checking: shown });
    const status = '[role="status"]';
    const lines = (node: Node) =>
      node instanceof Element ? [node, ...node.querySelectorAll(status)].filter((line) => line.matches(status)) : [];
    new MutationObserver((records) => {
      for (const { type, target, addedNodes } of records) {
        const set =
          type === "characterData" ? target.textContent === text : [...addedNodes].some((node) => node instanceof Text && node.data === text);
        if (set) {
          shown.push("later");
        }
        for (const node of addedNodes) {
          if (lines(node).some((line) => line.textContent === text)) {
            shown.push("with");
          }
        }
      }
    }).observe(document, { childList: true, characterData: true, subtree: true });
  }, CHECKING);
export const checkingShown = (page: Page) => page.evaluate(() => (window as unknown as { __checking: string[] }).__checking);
