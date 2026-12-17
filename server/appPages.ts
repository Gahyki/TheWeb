// The app host's pages past its landing, and the lowest role that opens each: the gate in appGate.ts
// enforces this list by path, and /api/me sends each account the part of it its role may open.
import { ACCOUNT_ROLES, type AccountRole, type MenuItem } from "./registrationContract.js";

export type AppPage = MenuItem & { minimumRole: AccountRole };

/** In menu order; each page links back to the landing. */
export const APP_PAGES: readonly AppPage[] = [{ path: "/sandbox", label: "Sandbox", minimumRole: "member" }];

export function rankAtLeast(role: AccountRole, minimum: AccountRole) {
  return ACCOUNT_ROLES.indexOf(role) >= ACCOUNT_ROLES.indexOf(minimum);
}

/** The page at exactly `path`, or undefined. */
export function pageAt(path: string, pages: readonly AppPage[] = APP_PAGES) {
  return pages.find((page) => page.path === path);
}

/** The pages `role` may open, in order, as /api/me sends them. */
export function menuFor(role: AccountRole, pages: readonly AppPage[] = APP_PAGES): MenuItem[] {
  return pages.filter((page) => rankAtLeast(role, page.minimumRole)).map(({ path, label }) => ({ path, label }));
}
