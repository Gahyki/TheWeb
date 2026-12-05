import { expect, type Page } from "@playwright/test";
import vercel from "../../vercel.json" with { type: "json" };
import { OWNER, test } from "../authStubs";
import {
  clickSun,
  recordPageLoads,
  sessionItems,
  waitForArmedSun,
  waitForArrival,
  waitForSunPhase,
} from "../helpers";

/**
 * Production smoke (the "prod" project): the built bundle under
 * `vite preview`, which serves vercel.json's headers and proxies /api to the
 * real API.
 */

type Violation = { directive: string; blocked: string };

const DEPLOYED_CSP = vercel.headers
  .flatMap((rule) => rule.headers)
  .find((header) => header.key === "Content-Security-Policy")?.value;

let errors: string[] = [];

test.beforeEach(async ({ page }) => {
  errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    const violations: Violation[] = [];
    (window as unknown as { __csp: Violation[] }).__csp = violations;
    document.addEventListener("securitypolicyviolation", (event) =>
      violations.push({ directive: event.violatedDirective, blocked: event.blockedURI }),
    );
  });
  // The real route would call GitHub.
  await page.route("**/api/github", (route) =>
    route.fulfill({ json: { repos: [], contributions: null } }),
  );
});

test.afterEach(async ({ page }) => {
  const violations = await page.evaluate(
    () => (window as unknown as { __csp: Violation[] }).__csp,
  );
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

function recordChunks(page: Page) {
  const served = new Map<string, number>();
  page.on("response", (response) => {
    const { pathname } = new URL(response.url());
    if (pathname.startsWith("/assets/")) {
      served.set(pathname, response.status());
    }
  });
  return (name: string) =>
    [...served].filter(([path]) => path.startsWith(`/assets/${name}-`)).map(([, status]) => status);
}

const SIGN_IN_CHUNKS = ["SignInDialog", "supabase-vendor"];

test("Supabase Auth loads only on the sun click, then signs in under the deployed CSP", async ({
  page,
}) => {
  const chunks = recordChunks(page);
  await page.goto("/");
  await waitForArrival(page, "earth");
  await page.keyboard.press("Escape");
  await waitForArrival(page, "overview");
  await waitForArmedSun(page);
  for (const name of SIGN_IN_CHUNKS) {
    expect(chunks(name), `${name} before the click`).toEqual([]);
  }

  await clickSun(page);
  await waitForSunPhase(page, "formed");
  const dialog = page.getByRole("dialog", { name: "Sign in" });
  await expect(dialog.getByLabel("Email")).toBeFocused();
  for (const name of SIGN_IN_CHUNKS) {
    await expect.poll(() => chunks(name), name).toEqual([200]);
  }

  await dialog.getByLabel("Email").fill(OWNER.email);
  await dialog.getByLabel("Password").fill(OWNER.password);
  await dialog.getByRole("button", { name: "Sign in" }).click();
  await expect(dialog.getByRole("status")).toHaveText("Signed in.");
});

const SIGN_IN_BYTES = 120_000;
const OTHER_SUPABASE_SERVICES = ["rest/v1", "storage/v1", "functions/v1", "realtime/v1"];

test("the sun click downloads Supabase Auth alone, within the sign-in's byte budget", async ({
  page,
}) => {
  await page.goto("/system");
  await waitForArrival(page, "overview");
  await waitForArmedSun(page);
  const downloads: Promise<[string, Buffer]>[] = [];
  page.on("response", (response) => {
    const { pathname } = new URL(response.url());
    if (pathname.startsWith("/assets/")) {
      downloads.push(response.body().then((body) => [pathname, body]));
    }
  });

  await clickSun(page);
  await waitForSunPhase(page, "formed");
  await expect(page.getByRole("dialog", { name: "Sign in" }).getByLabel("Email")).toBeFocused();
  const files = await Promise.all(downloads);
  const names = files.map(
    ([path]) => SIGN_IN_CHUNKS.find((name) => path.startsWith(`/assets/${name}-`)) ?? path,
  );
  expect(names).toEqual(expect.arrayContaining(SIGN_IN_CHUNKS));
  const bytes = files.reduce((sum, [, body]) => sum + body.length, 0);
  expect(bytes, `bytes downloaded by the sun click: ${names.join(", ")}`).toBeLessThanOrEqual(
    SIGN_IN_BYTES,
  );
  for (const [path, body] of files) {
    expect(
      OTHER_SUPABASE_SERVICES.filter((service) => body.includes(service)),
      path,
    ).toEqual([]);
  }
});

test("/void opens the sign-in under the deployed CSP", async ({ page, auth }) => {
  const chunks = recordChunks(page);
  const response = await page.goto("/void");
  expect(response?.headers()["content-security-policy"]).toBe(DEPLOYED_CSP);
  await waitForSunPhase(page, "formed");
  await expect(page.getByRole("dialog", { name: "Sign in" }).getByLabel("Email")).toBeFocused();
  await expect(page).toHaveURL("/void");
  for (const name of SIGN_IN_CHUNKS) {
    await expect.poll(() => chunks(name), name).toEqual([200]);
  }
  expect(auth.requests).toEqual([]);
});

const SIGN_IN_CHUNK = /\/assets\/SignInDialog-[^/]+\.js$/;

async function answerChunkWithHomePage(page: Page, times?: number, held?: Promise<void>) {
  await page.route(
    SIGN_IN_CHUNK,
    async (route) => {
      await held;
      const home = await route.fetch({ url: new URL("/", route.request().url()).href });
      await route.fulfill({ status: 200, contentType: "text/html", body: await home.text() });
    },
    { times },
  );
}

function chunkContentTypes(page: Page) {
  const types: string[] = [];
  page.on("response", (response) => {
    if (SIGN_IN_CHUNK.test(new URL(response.url()).pathname)) {
      types.push(response.headers()["content-type"] ?? "");
    }
  });
  return types;
}

test("a sign-in chunk answered with the home page, as after a deploy, reloads the page once into the form", async ({
  page,
}) => {
  const loads = recordPageLoads(page);
  const types = chunkContentTypes(page);
  await answerChunkWithHomePage(page, 1);
  await page.goto("/system");
  await waitForArrival(page, "overview");
  await clickSun(page);
  await expect.poll(() => types.length, { timeout: 20_000 }).toBe(2);
  await waitForSunPhase(page, "formed");

  await expect(page.getByRole("dialog", { name: "Sign in" }).getByLabel("Email")).toBeFocused();
  await expect(page).toHaveURL("/void");
  expect(types.map((type) => type.split(";")[0])).toEqual(["text/html", "text/javascript"]);
  expect(loads).toEqual(["/system", "/void"]);
  expect(await sessionItems(page)).toEqual({});
});

test("a sign-in chunk that keeps coming back as the home page reloads once, then leaves the black hole empty", async ({
  page,
}) => {
  const loads = recordPageLoads(page);
  const types = chunkContentTypes(page);
  await answerChunkWithHomePage(page);
  await page.goto("/void", { waitUntil: "commit" });
  await expect.poll(() => types.length, { timeout: 20_000 }).toBe(2);
  await waitForSunPhase(page, "formed");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await sessionItems(page)).toEqual({ "signIn:chunkReload": "1" });

  await page.getByRole("navigation", { name: "Sections" }).getByText("Experience", { exact: true }).click();
  await waitForArrival(page, "saturn");
  await expect(page).toHaveURL("/experience");
  expect(types).toHaveLength(2);
  expect(loads).toEqual(["/void", "/void"]);
});

test("a sign-in chunk answered with the home page after the visitor left the black hole reloads once on the next open, into the form", async ({
  page,
}) => {
  const loads = recordPageLoads(page);
  const types = chunkContentTypes(page);
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await answerChunkWithHomePage(page, 2, held);
  const requested = page.waitForRequest((request) => SIGN_IN_CHUNK.test(new URL(request.url()).pathname));
  await page.goto("/system");
  await waitForArrival(page, "overview");
  await clickSun(page);
  await requested;
  await page.getByRole("navigation", { name: "Sections" }).getByText("Experience", { exact: true }).click();
  await waitForArrival(page, "saturn");
  release();
  await expect.poll(() => types.length, "the chunk came back as the home page").toBe(1);
  expect(loads).toEqual(["/system"]);
  expect(await sessionItems(page)).toEqual({});

  await page.keyboard.press("Escape");
  await waitForArrival(page, "overview");
  await clickSun(page);
  await expect.poll(() => types.length, { timeout: 20_000 }).toBe(3);
  await waitForSunPhase(page, "formed");
  await expect(page.getByRole("dialog", { name: "Sign in" }).getByLabel("Email")).toBeFocused();
  await expect(page).toHaveURL("/void");
  expect(types.map((type) => type.split(";")[0])).toEqual(["text/html", "text/html", "text/javascript"]);
  expect(loads).toEqual(["/system", "/void"]);
  expect(await sessionItems(page)).toEqual({});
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
