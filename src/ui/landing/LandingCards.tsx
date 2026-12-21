import { useId } from "react";
import type { MenuItem } from "../../contract/registration.js";
import { signInBeside, useSiteStore } from "../../state/store";
import { Reveal } from "../Reveal";

/** What the Apps show an account whose role opens no app. */
const NO_APPS = "No apps for your account yet.";

/** The landing's cards: a nav named by its "Apps" heading, where focus starts, with a link to each app the account may open, or with none, a line that says so, which describes the heading too, since Tab passes it. */
export function LandingCards({ items, shown }: { items: readonly MenuItem[]; shown: boolean }) {
  const large = useSiteStore((state) => state.isMobile);
  const beside = useSiteStore(signInBeside);
  const headingId = useId();
  const noneId = useId();
  const none = items.length === 0;
  const heading = large
    ? beside
      ? "gap-4 text-2xl tracking-[0.3em]"
      : "gap-4 text-3xl tracking-[0.3em]"
    : "gap-6 text-4xl tracking-[0.35em]";
  const title = (
    <h1
      id={headingId}
      tabIndex={-1}
      data-focus-start
      aria-describedby={none ? noneId : undefined}
      className={`flex items-center font-extralight uppercase text-white [text-shadow:0_0_24px_rgb(207_250_254/0.45)] focus:outline-hidden ${heading}`}
    >
      Apps
      <span aria-hidden="true" className="h-px flex-1 bg-linear-to-r from-cyan-100/50 via-white/10 to-transparent" />
    </h1>
  );
  const column = `flex flex-col ${large ? "gap-5" : "gap-8"}`;
  return (
    // Mounted with the Account button, it still fades in after it.
    <Reveal show={shown} i={2} enterOnMount>
      {none ? (
        <div className={column}>
          {title}
          <p id={noneId} className={`text-sm font-light text-white/70 ${large ? "" : "lg:text-[15px]/normal"}`}>{NO_APPS}</p>
        </div>
      ) : (
        <nav aria-labelledby={headingId} className={column}>
          {title}
          {/* A lone card fills the column; more share rows where they fit. */}
          <ul
            className={`grid ${
              large
                ? "grid-cols-[repeat(auto-fit,minmax(min(100%,16rem),1fr))] gap-3"
                : "grid-cols-[repeat(auto-fit,minmax(min(100%,18rem),1fr))] gap-4"
            }`}
          >
            {items.map((item) => (
              <Card key={item.href} item={item} large={large} />
            ))}
          </ul>
        </nav>
      )}
    </Reveal>
  );
}

/** One app: its title names the link, and its one line describes it. A plain link in this tab, to this host or another app's. Under 1024px a desktop's card keeps a touch screen's type, so from 769px the longest title and line fit on one line each. */
function Card({ item, large }: { item: MenuItem; large: boolean }) {
  const titleId = useId();
  const lineId = useId();
  return (
    <li className="flex">
      <a
        href={item.href}
        rel="noopener"
        aria-labelledby={titleId}
        aria-describedby={lineId}
        className={`group flex w-full flex-col border border-white/15 bg-black/60 px-5 py-5 transition-colors duration-300 hover:border-cyan-100/40 focus:outline-hidden focus-visible:border-cyan-100/40 focus-visible:ring-1 focus-visible:ring-white/60 motion-reduce:transition-none forced-colors:bg-[Canvas] ${
          large ? "gap-2" : "gap-2.5"
        }`}
      >
        <span className="flex items-baseline justify-between gap-3">
          <span
            id={titleId}
            className={`text-[13px] uppercase tracking-[0.25em] text-white/85 transition-colors duration-300 group-hover:text-white motion-reduce:transition-none ${
              large ? "" : "lg:text-sm lg:tracking-[0.3em]"
            }`}
          >
            {item.label}
          </span>
          <span
            aria-hidden="true"
            className="text-base text-cyan-100/40 transition-colors duration-300 group-hover:text-cyan-100/80 motion-reduce:transition-none"
          >
            →
          </span>
        </span>
        <span id={lineId} className={`text-sm font-light text-white/55 ${large ? "" : "lg:text-[15px]/normal"}`}>
          {item.description}
        </span>
      </a>
    </li>
  );
}
