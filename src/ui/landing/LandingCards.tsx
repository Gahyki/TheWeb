import { useId } from "react";
import type { MenuItem } from "../../../server/registrationContract.js";
import { useSiteStore } from "../../state/store";
import { Eyebrow, Reveal } from "../Reveal";

/** The landing's cards, after the account: a nav named by its "Apps" heading, with a link to each app the account may open. */
export function LandingCards({ items, shown }: { items: readonly MenuItem[]; shown: boolean }) {
  const large = useSiteStore((state) => state.isMobile);
  const headingId = useId();
  if (items.length === 0) {
    return null;
  }
  return (
    // Mounted with the account, it still fades in after it.
    <Reveal show={shown} i={2} enterOnMount className="mt-3">
      <nav aria-labelledby={headingId} className="flex flex-col gap-3">
        <Eyebrow as="h2" id={headingId}>
          Apps
        </Eyebrow>
        {/* On a phone or touch screen a lone card fills the column, like Sign out; on a desktop cards keep a card's width. Two share a row where they fit. */}
        <ul
          className={`grid gap-3 ${
            large
              ? "grid-cols-[repeat(auto-fit,minmax(min(100%,14rem),1fr))]"
              : "grid-cols-[repeat(auto-fill,minmax(min(100%,14rem),15rem))]"
          }`}
        >
          {items.map((item) => (
            <Card key={item.href} item={item} large={large} />
          ))}
        </ul>
      </nav>
    </Reveal>
  );
}

/** One app: its title names the link, and its one line describes it. */
function Card({ item, large }: { item: MenuItem; large: boolean }) {
  const titleId = useId();
  const lineId = useId();
  return (
    <li className="flex">
      <a
        href={item.href}
        aria-labelledby={titleId}
        aria-describedby={lineId}
        className={`group flex w-full flex-col gap-2 border border-white/15 bg-black/60 px-4 transition-colors duration-300 hover:border-cyan-100/40 focus:outline-hidden focus-visible:border-cyan-100/40 focus-visible:ring-1 focus-visible:ring-white/60 motion-reduce:transition-none forced-colors:bg-[Canvas] ${
          large ? "py-4" : "py-3"
        }`}
      >
        <span className="flex items-baseline justify-between gap-3">
          <span
            id={titleId}
            className={`uppercase text-white/80 transition-colors duration-300 group-hover:text-white motion-reduce:transition-none ${
              large ? "text-xs tracking-[0.25em]" : "text-[10px] tracking-[0.3em]"
            }`}
          >
            {item.label}
          </span>
          <span
            aria-hidden="true"
            className="text-xs text-cyan-100/40 transition-colors duration-300 group-hover:text-cyan-100/80 motion-reduce:transition-none"
          >
            →
          </span>
        </span>
        <span id={lineId} className={`font-light text-white/50 ${large ? "text-sm" : "text-xs"}`}>
          {item.description}
        </span>
      </a>
    </li>
  );
}
