import { test as base, expect } from "@playwright/test";

/** What the Vite client throws when its HMR socket never opens (only with an HMR client port, as under TUNNEL_HOST). */
const VITE_SOCKET_ERROR = "WebSocket closed without opened.";

/** Playwright's test, failing any test whose page throws an uncaught error other than VITE_SOCKET_ERROR. */
export const testWithoutStubs = base.extend<{ pageErrors: undefined }>({
  pageErrors: [
    async ({ page }, use) => {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await use(undefined);
      expect(errors.filter((message) => message !== VITE_SOCKET_ERROR), "page errors").toEqual([]);
    },
    { auto: true },
  ],
});

/**
 * That test, with /api/github and /api/age stubbed (a spec's own page.route()
 * still wins, since the newest route matches first). A page.route() turns off
 * the HTTP cache.
 */
export const test = testWithoutStubs.extend<{ stubbedApi: undefined }>({
  stubbedApi: [
    async ({ page }, use) => {
      await page.route("**/api/github", (route) => route.fulfill({ json: { repos: [], contributions: null } }));
      await page.route("**/api/age", (route) => route.fulfill({ json: { age: 26 } }));
      await use(undefined);
    },
    { auto: true },
  ],
});
