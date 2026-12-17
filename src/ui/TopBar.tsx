import type { ReactNode } from "react";
import { hostRole } from "../hosts";
import { useSiteStore } from "../state/store";

/** The top bar's round button, as /void's back button on a phone: the base, its colours at rest, and its size on a phone. */
export const ROUND_BUTTON = {
  base:
    "flex items-center justify-center rounded-full border backdrop-blur-sm focus:outline-hidden focus-visible:ring-1 focus-visible:ring-white/60",
  rest: "border-white/15 bg-black/50 text-white/70",
  phone: "mt-3 h-11 w-11",
};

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
