import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expect, type Locator, type Page, type TestInfo } from "@playwright/test";
import { totpCode } from "../../tests/helpers/totp";
import { test as base, testWithoutStubs as baseWithoutStubs } from "../fixtures";
import { expectSeen } from "../helpers";
import { type Account, APP, type Invite, type Names } from "./accounts";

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

const STEP_MS = 30_000;

/**
 * Each key's last used TOTP step, shared by every worker, repeat and retry (the owner is one account for all
 * of them), and the lock that keeps their codes in order. Playwright empties test-results/ before each run.
 */
const STEPS_DIR = fileURLToPath(new URL("../../test-results/totp-steps/", import.meta.url));
/** Longer than any holder takes to send its code: a lock this old was left by a worker that died. */
const STALE_LOCK_MS = 60_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The base32 key of an otpauth:// URI or of a setup key as the page shows it. */
const keyOf = (key: string) =>
  (key.startsWith("otpauth:") ? (new URL(key).searchParams.get("secret") ?? "") : key).replace(/[=\s]+/g, "").toUpperCase();

/** Runs `work` while this process holds `id`'s lock: a directory, which only one process can make. */
async function holding<Result>(id: string, work: () => Promise<Result>) {
  await mkdir(STEPS_DIR, { recursive: true });
  const lock = `${STEPS_DIR}${id}.lock`;
  for (;;) {
    try {
      await mkdir(lock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
      const age = await stat(lock).then(
        (info) => Date.now() - info.mtimeMs,
        () => 0,
      );
      if (age > STALE_LOCK_MS) {
        await rm(lock, { recursive: true, force: true });
      } else {
        await sleep(50);
      }
    }
  }
  try {
    return await work();
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

/**
 * Hands `send` a code the server still takes for `key`, which counts as used from then on, and holds `key` until
 * `send` returns, so the server gets each key's codes in order: it takes the steps around its own (T-1 to T+1)
 * after the last one it took. A member made by the fixture or the owner was set up with step T-1. So: the
 * current step, else the step after the last one used, waiting for it (and giving the test that time) if needed.
 */
export async function nextCode<Result>(key: string, send: (code: string) => Promise<Result>): Promise<Result> {
  const id = keyOf(key);
  const ledger = `${STEPS_DIR}${id}.step`;
  for (;;) {
    const sent: { wait: number } | { result: Result } = await holding(id, async () => {
      const last = await readFile(ledger, "utf8").then(Number, () => undefined);
      const current = Math.floor(Date.now() / STEP_MS);
      const step = last === undefined || last < current ? current : last + 1;
      const wait = (step - 1) * STEP_MS - Date.now();
      if (wait > 0) {
        return { wait };
      }
      await writeFile(ledger, String(step));
      return { result: await send(totpCode(id, step * STEP_MS)) };
    });
    if ("result" in sent) {
      return sent.result;
    }
    const info = test.info();
    info.setTimeout(info.timeout + sent.wait + 1_000);
    await sleep(sent.wait + 100);
  }
}

/** The next code for `key` in the Sign in dialog, sent with Verify. */
export async function verifyCode(page: Page, key: string) {
  const form = page.getByRole("dialog", { name: "Sign in" });
  await nextCode(key, async (code) => {
    await form.getByLabel("Code", { exact: true }).fill(code);
    const answered = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/auth/two-factor/verify-totp");
    await form.getByRole("button", { name: "Verify" }).click();
    await answered;
  });
}

/** Password, then a TOTP code, on the app host's /sign-in. */
export async function signIn(page: Page, account: Account) {
  const form = page.getByRole("dialog", { name: "Sign in" });
  await form.getByLabel("Email").fill(account.email);
  await form.getByLabel("Password").fill(account.password);
  await form.getByRole("button", { name: "Sign in" }).click();
  await verifyCode(page, account.totpURI);
}

/** The landing's cards: a nav of links named by its "Apps" heading. */
export const cards = (page: Page) => page.getByRole("navigation", { name: "Apps" });

/** The cards' heading, the landing's title, where focus starts. */
export const appsHeading = (page: Page) => page.getByRole("heading", { name: "Apps", level: 1 });

/** The card titled `title`, a link named by it. */
export const card = (page: Page, title: string) => cards(page).getByRole("link", { name: title, exact: true });

/** The Archive's card, which owner and premium accounts get: a link to its sign-in, on its own host. */
export const ARCHIVE = { href: "https://archive.gahyki.com/api/auth/sign-in", label: "Archive", description: "A small drive for your files." } as const;

/** The Archive card's link, for a check inside the page. */
export const ARCHIVE_LINK = `nav a[href="${ARCHIVE.href}"]`;

/** What the Apps show in place of cards to an account whose role opens no app. */
export const NO_APPS = "No apps for your account yet.";

/** Answers the Archive's host with a page of its own, so no test reaches the real Archive. */
export const stubArchive = (page: Page) =>
  page.route(`${new URL(ARCHIVE.href).origin}/**`, (route) =>
    route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Archive</title><p>The Archive's sign-in</p>" }),
  );

/** In this tab, after a click on the Archive card: the Archive's sign-in, stubbed. */
export async function expectArchive(page: Page) {
  await expect(page).toHaveURL(ARCHIVE.href);
  await expect(page.getByText("The Archive's sign-in", { exact: true })).toBeVisible();
}

/** Where `part` is drawn. */
export async function boxOf(part: Locator) {
  const box = await part.boundingBox();
  expect(box, `${part} drawn`).not.toBeNull();
  return box ?? { x: 0, y: 0, width: 0, height: 0 };
}

/** The landing's Account button, at the top right. */
export const accountButton = (page: Page) => page.getByRole("button", { name: "Account", exact: true });

/** The panel the Account button shows: its Account tab (who is signed in, and Sign out) and its Settings tab. */
export const accountPanel = (page: Page) => page.getByRole("region", { name: "Account" });

/** The account panel's tab named `name`. */
export const accountTab = (panel: Locator, name: "Account" | "Settings") => panel.getByRole("tab", { name, exact: true });

/** "First Last", as the Account tab shows an account's names. */
export const fullName = ({ firstName, lastName }: Names) => `${firstName} ${lastName}`;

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

/** Opens the account panel on its Settings tab. */
export async function openSettings(page: Page) {
  const panel = await openAccount(page);
  await accountTab(panel, "Settings").click();
  await expect(accountTab(panel, "Settings")).toHaveAttribute("aria-selected", "true");
  return panel;
}

/** The names /api/me answers for an account that has set none, as the owner. */
export const NO_NAMES = { firstName: null, lastName: null } as const;

/**
 * The landing at "/": the Account button, with `account` behind it on the Account tab (its name, or no name line
 * with NO_NAMES), the Apps (the Archive card for the owner and premium, a line saying there are none for a
 * member), and none of the resume's chrome.
 */
export async function expectLanding(
  page: Page,
  account: Pick<Account, "email"> & (Names | typeof NO_NAMES),
  role: "Owner" | "Premium" | "Member",
) {
  await expect(page).toHaveURL(`${APP}/`);
  const button = accountButton(page);
  await expect(button).toBeVisible();
  await expect(button).toHaveAttribute("aria-expanded", "false");
  const panel = await accountPanelOf(page);
  await expect(panel, "the account, hidden until its button opens it").toBeHidden();
  const { firstName, lastName } = account;
  const name = firstName === null || lastName === null ? [] : [fullName({ firstName, lastName })];
  // Who, line by line, and nothing else: no empty line where an unset name would go.
  const who = panel.getByText(account.email, { exact: true }).locator("..");
  await expect(who.locator(":scope > *")).toHaveText([...name, account.email, role]);
  // The landing's Account tab says who, not that they are signed in; the single-host view off it still does.
  await expect(panel.getByText("Signed in", { exact: true })).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Sign out", includeHidden: true })).toBeAttached();
  // No dialog: the cards' column is the page.
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const signedIn = page.getByRole("status").filter({ hasText: /^Signed in\.$/ });
  await expect(signedIn).toHaveCount(1);
  expect((await signedIn.boundingBox())?.width, "its live line, for screen readers only").toBeLessThanOrEqual(1);
  await expect(appsHeading(page)).toBeVisible();
  if (role === "Member") {
    const none = page.getByText(NO_APPS, { exact: true });
    await expect(none).toBeVisible();
    await expect(cards(page)).toHaveCount(0);
    await expectSeen(none, button);
  } else {
    const apps = cards(page);
    await expect(apps.getByRole("listitem")).toHaveCount(1);
    const archive = apps.getByRole("link");
    await expect(archive).toHaveAccessibleName(ARCHIVE.label);
    await expect(archive).toHaveAccessibleDescription(ARCHIVE.description);
    // A plain link, in this tab.
    await expect(archive).toHaveAttribute("href", ARCHIVE.href);
    await expect(archive).toHaveAttribute("rel", "noopener");
    await expect(archive).not.toHaveAttribute("target");
    const [title, line] = [archive.getByText(ARCHIVE.label, { exact: true }), archive.getByText(ARCHIVE.description, { exact: true })];
    await expect(title).toBeVisible();
    await expect(line).toBeVisible();
    await expectSeen(title, line, button);
  }
  // At most the Apps nav: neither the resume's tabs nor a menu.
  await expect(page.getByRole("navigation")).toHaveCount(role === "Member" ? 0 : 1);
  await expect(page.locator("[data-closer]")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "gahyki" })).toHaveAttribute("aria-current", "page");
  await expect(page).toHaveTitle("Gahyki");
}

/** Marks this document, so a later check tells whether the page was loaded again. */
export const markDocument = (page: Page) => page.evaluate(() => Object.assign(window, { __sameDocument: true }));
export const sameDocument = (page: Page) =>
  page.evaluate(() => (window as unknown as { __sameDocument?: boolean }).__sameDocument === true);

/** A 204 for `url` leaves the page in place, as if it went on and the back/forward cache kept it; returns whether it was asked for. */
export async function keep(page: Page, url: Parameters<Page["route"]>[0]) {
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

/** The names the specs register with in the browser; neither is an email or a role label, which the specs match as exact text. */
export const REGISTERED_NAMES: Names = { firstName: "Ada", lastName: "Lovelace" };

/**
 * Registers `invite` in its open "Create account" dialog with `names`, up to the backup codes; returns the setup key,
 * whose step is now used.
 */
export async function register(page: Page, invite: Invite, password: string, names: Names = REGISTERED_NAMES) {
  const dialog = page.getByRole("dialog", { name: "Create account" });
  await expect(dialog.getByLabel("Email")).toHaveValue(invite.email);
  await dialog.getByLabel("First name", { exact: true }).fill(names.firstName);
  await dialog.getByLabel("Last name", { exact: true }).fill(names.lastName);
  await dialog.getByLabel("Password", { exact: true }).fill(password);
  await dialog.getByLabel("Repeat password").fill(password);
  await dialog.getByRole("button", { name: "Continue" }).click();
  const key = (await dialog.getByText(/^(?:[A-Z2-7]{4} )+[A-Z2-7]{1,4}$/).textContent()) ?? "";
  await nextCode(key, async (code) => {
    await dialog.getByLabel("Code", { exact: true }).fill(code);
    await dialog.getByRole("button", { name: "Create account" }).click();
    await expect(dialog.getByRole("list", { name: "Backup codes" }).getByRole("listitem")).toHaveCount(10);
  });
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
