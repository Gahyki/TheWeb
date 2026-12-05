import { test as base, expect } from "@playwright/test";

/** Playwright's test, failing any test whose page throws an uncaught error. */
export const test = base.extend<{ pageErrors: undefined }>({
  pageErrors: [
    async ({ page }, use) => {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await use(undefined);
      expect(errors.filter((message) => !message.includes("WebSocket")), "page errors").toEqual([]);
    },
    { auto: true },
  ],
});
