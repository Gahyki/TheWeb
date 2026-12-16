import { routeOf } from "../../router";
import { BODY_MAP, BODY_ORDER } from "../../scene/config";
import { useSiteStore } from "../../state/store";
import { TopBar } from "../TopBar";
import { PlanetGlyph, SystemGlyph } from "./PlanetGlyph";

/** The phone's bottom bar, which the landing's menu uses too. */
export const TAB_BAR =
  "fixed inset-x-0 bottom-0 z-40 border-t border-white/10 bg-black/75 pb-[env(safe-area-inset-bottom)] backdrop-blur-md";
/** A tab in it: a full-height target whose focus ring, and forced-colors outline, stay on screen. */
export const TAB =
  "flex h-(--tab-bar) w-full items-center justify-center focus:outline-hidden focus:forced-colors:-outline-offset-2 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-white/60 active:bg-white/5";

/**
 * Phone chrome: wordmark + back-to-system button up top, and the section
 * tabs as a bottom tab bar in the thumb zone (44px+ targets, safe-area
 * aware) — app conventions instead of a wrapped row of tiny links.
 */
export function MobileChrome() {
  const view = useSiteStore((state) => state.view);
  const navigate = useSiteStore((state) => state.navigate);
  const showBack = useSiteStore((state) => routeOf(state) !== "overview");

  return (
    <>
      <TopBar>
        <button
          type="button"
          data-closer
          onClick={() => navigate("overview")}
          aria-label="Back to the solar system"
          tabIndex={showBack ? 0 : -1}
          className={`mt-3 flex h-11 w-11 items-center justify-center rounded-full border border-white/15 bg-black/50 text-white/70 backdrop-blur-sm transition-opacity duration-500 focus:outline-hidden focus-visible:ring-1 focus-visible:ring-white/60 ${
            showBack ? "pointer-events-auto opacity-100" : "pointer-events-none opacity-0"
          }`}
        >
          <SystemGlyph />
        </button>
      </TopBar>
      <nav aria-label="Sections" className={TAB_BAR}>
        <ul className="grid grid-cols-5">
          {BODY_ORDER.map((id) => {
            const active = view === id;
            return (
              <li key={id}>
                <button
                  type="button"
                  onClick={() => navigate(id)}
                  aria-current={active ? "page" : undefined}
                  className={`${TAB} flex-col gap-1`}
                >
                  <PlanetGlyph id={id} active={active} />
                  <span
                    className={`text-[11px] leading-none tracking-wide transition-colors duration-300 ${
                      active ? "text-white" : "text-white/45"
                    }`}
                  >
                    {BODY_MAP[id].sectionLabel}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      </nav>
    </>
  );
}
