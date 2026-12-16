import type { ReactNode } from "react";
import { hostRole } from "../hosts";
import { useSiteStore } from "../state/store";

/** The box of the desktop nav right of the wordmark: the resume's tabs, or the landing's menu. */
export const TOP_NAV = "pointer-events-auto flex max-w-[72%] flex-wrap justify-end gap-x-4 gap-y-2 sm:max-w-none sm:gap-6";
/** An item in it, without its colors. */
export const TOP_TAB =
  "text-[10px] uppercase tracking-[0.3em] transition-colors duration-300 focus:outline-hidden focus-visible:ring-1 focus-visible:ring-white/60";

/** On the app host, its landing, which signed out is /void's sign-in; elsewhere, the overview. */
function goHome() {
  const state = useSiteStore.getState();
  if (hostRole(window.location).role !== "app") {
    state.navigate("overview");
  } else if (state.blackHole === "off") {
    state.openBlackHole("history");
  }
}

/** The wordmark. On the app host with the black hole open it is already there, and says so. */
function Wordmark() {
  const isMobile = useSiteStore((state) => state.isMobile);
  const here = useSiteStore((state) => state.blackHole !== "off") && hostRole(window.location).role === "app";
  return (
    <button
      type="button"
      data-wordmark
      onClick={goHome}
      aria-current={here ? "page" : undefined}
      className={`pointer-events-auto font-mono text-xs uppercase tracking-[0.45em] text-white/80 focus:outline-hidden focus-visible:ring-1 focus-visible:ring-white/60 ${
        isMobile ? "flex h-11 items-center" : "transition-colors hover:text-white"
      }`}
    >
      gahyki
    </button>
  );
}

/** The top bar of every chrome, so the wordmark stays put when one takes another's place: the wordmark, and `children` on the right. */
export function TopBar({ children }: { children?: ReactNode }) {
  const isMobile = useSiteStore((state) => state.isMobile);
  return (
    <header
      className={`pointer-events-none fixed inset-x-0 top-0 z-30 flex items-start justify-between ${
        isMobile ? "px-4 pt-[env(safe-area-inset-top)]" : "p-5 sm:p-7"
      }`}
    >
      <Wordmark />
      {children}
    </header>
  );
}
