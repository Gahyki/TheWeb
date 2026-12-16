import { routeOf } from "../router";
import { BODY_MAP, BODY_ORDER } from "../scene/config";
import { useSiteStore } from "../state/store";
import { LandingChrome } from "./landing/LandingChrome";
import { MobileChrome } from "./mobile/MobileChrome";
import { TOP_NAV, TOP_TAB, TopBar } from "./TopBar";

/** Persistent minimal chrome: wordmark, section nav, back affordance; on the app host's landing, the wordmark and its menu. */
export function Chrome() {
  const isMobile = useSiteStore((state) => state.isMobile);
  const landing = useSiteStore((state) => state.landing);
  if (landing) {
    return <LandingChrome menu={landing.menu} />;
  }
  return isMobile ? <MobileChrome /> : <DesktopChrome />;
}

function DesktopChrome() {
  const view = useSiteStore((state) => state.view);
  const navigate = useSiteStore((state) => state.navigate);
  const showBack = useSiteStore((state) => routeOf(state) !== "overview");

  return (
    <>
      <TopBar>
        <nav aria-label="Sections" className={TOP_NAV}>
          {BODY_ORDER.map((id) => (
            <button
              key={id}
              type="button"
              onClick={() => navigate(id)}
              aria-current={view === id ? "page" : undefined}
              className={`${TOP_TAB} ${view === id ? "text-white" : "text-white/40 hover:text-white/80"}`}
            >
              {BODY_MAP[id].sectionLabel}
            </button>
          ))}
        </nav>
      </TopBar>
      <div
        className={`fixed inset-x-0 bottom-0 z-30 flex justify-center pb-5 transition-opacity duration-700 ${
          showBack ? "opacity-100" : "pointer-events-none opacity-0"
        }`}
      >
        <button
          type="button"
          data-closer
          onClick={() => navigate("overview")}
          tabIndex={showBack ? 0 : -1}
          className={`rounded-full border border-white/15 bg-black/70 px-5 py-2 text-[10px] uppercase tracking-[0.3em] text-white/60 backdrop-blur-sm transition hover:border-white/40 hover:text-white focus:outline-hidden focus-visible:ring-1 focus-visible:ring-white/60 ${
            showBack ? "pointer-events-auto" : "pointer-events-none"
          }`}
        >
          ← to system
          <span className="ml-3 hidden text-white/30 sm:inline">esc</span>
        </button>
      </div>
    </>
  );
}
