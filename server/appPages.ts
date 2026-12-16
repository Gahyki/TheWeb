// The app host's pages past its landing, and the lowest role that opens each: the gate in appGate.ts
// enforces this list by path, and /api/me sends each account the part of it its role may open.
import type { MenuItem } from "./registrationContract.js";

/** Lowest first; the owner opens everything. No account is "family" yet: the role column and invites make only owner and member. */
const RANK = ["member", "family", "owner"] as const;

export type RankedRole = (typeof RANK)[number];

export type AppPage = MenuItem & { minimumRole: RankedRole };

/** In menu order; each page links back to the landing. */
export const APP_PAGES: readonly AppPage[] = [{ path: "/sandbox", label: "Sandbox", minimumRole: "member" }];

export function rankAtLeast(role: RankedRole, minimum: RankedRole) {
  return RANK.indexOf(role) >= RANK.indexOf(minimum);
}

/** The page at exactly `path`, or undefined. */
export function pageAt(path: string, pages: readonly AppPage[] = APP_PAGES) {
  return pages.find((page) => page.path === path);
}

/** The pages `role` may open, in order, as /api/me sends them. */
export function menuFor(role: RankedRole, pages: readonly AppPage[] = APP_PAGES): MenuItem[] {
  return pages.filter((page) => rankAtLeast(role, page.minimumRole)).map(({ path, label }) => ({ path, label }));
}
