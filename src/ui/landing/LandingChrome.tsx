import type { MenuItem } from "../../../server/registrationContract.js";
import { useSiteStore } from "../../state/store";
import { TAB, TAB_BAR } from "../mobile/MobileChrome";
import { TOP_NAV, TOP_TAB, TopBar } from "../TopBar";

/** The landing's chrome: the wordmark, and the menu where the resume's tabs go, at the top on desktop and as the bottom bar on a phone. */
export function LandingChrome({ menu }: { menu: readonly MenuItem[] }) {
  const isMobile = useSiteStore((state) => state.isMobile);
  return (
    <>
      <TopBar>
        {!isMobile && menu.length > 0 && (
          <nav aria-label="Menu" className={TOP_NAV}>
            {menu.map((item) => (
              <a key={item.path} href={item.path} className={`${TOP_TAB} text-white/60 hover:text-white`}>
                {item.label}
              </a>
            ))}
          </nav>
        )}
      </TopBar>
      {isMobile && menu.length > 0 && (
        <nav aria-label="Menu" className={TAB_BAR}>
          <ul className="flex">
            {menu.map((item) => (
              <li key={item.path} className="min-w-0 flex-1">
                <a href={item.path} className={`${TAB} text-[11px] leading-none tracking-wide text-white/70`}>
                  {item.label}
                </a>
              </li>
            ))}
          </ul>
        </nav>
      )}
    </>
  );
}
