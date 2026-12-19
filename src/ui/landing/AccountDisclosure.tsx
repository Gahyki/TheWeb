import { type KeyboardEvent, type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useSiteStore } from "../../state/store";
import { Reveal } from "../Reveal";
import { ROUND_BUTTON } from "../TopBar";
import { tabAfterKey } from "./tabKeys";

const TABS = [
  { key: "account", label: "Account" },
  { key: "settings", label: "Settings" },
] as const;
type Tab = (typeof TABS)[number]["key"];

/** A person, head over shoulders, in the glyphs' thin strokes. */
function PersonGlyph({ size }: { size: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
      <g fill="none" stroke="currentColor" strokeWidth="1" strokeLinecap="round">
        <circle cx="12" cy="8.5" r="3.5" />
        <path d="M5 19.5c1.3-3.6 3.9-5.5 7-5.5s5.7 1.9 7 5.5" />
      </g>
    </svg>
  );
}

/**
 * The landing's Account button, at the top right in the top bar's row, and the panel it shows under it: the Account
 * and Settings tabs, which render only the selected one's contents, over one `status` for both. Escape, a click or tap
 * outside, or focus moving to another control closes the panel. A new `error` opens it, so the error shows, when focus
 * is on the button, in the panel or nowhere; elsewhere the panel could cover the focused control, so only screen readers
 * hear the error until the panel opens. Closed with no request out, it goes back to the Account tab, which drops what
 * Settings held, and calls `onSettled`; moved to the other tab with no request out, it calls `onSettled` too.
 */
export function AccountDisclosure({
  shown,
  error,
  busy,
  account,
  settings,
  status,
  onSettled,
}: {
  shown: boolean;
  error: string | undefined;
  /** A request is out: a close keeps the tab, and so a delete's confirmation, until it answers. */
  busy: boolean;
  account: ReactNode;
  settings: ReactNode;
  status: ReactNode;
  onSettled: () => void;
}) {
  const large = useSiteStore((state) => state.isMobile);
  const panelId = useId();
  const tabsId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<Tab>("account");
  const [lastError, setLastError] = useState(error);
  const [unseen, setUnseen] = useState<string>();
  if (error !== lastError) {
    setLastError(error);
    const active = document.activeElement;
    if (error && (!active || active === document.body || rootRef.current?.contains(active))) {
      setOpen(true);
    }
    setUnseen(error);
  }
  if (open && unseen) {
    setUnseen(undefined);
  }

  // An error that came while it was closed may sit below a short panel's fold.
  useLayoutEffect(() => {
    if (open) {
      panelRef.current?.querySelector('[role="alert"]')?.scrollIntoView({ block: "nearest" });
    }
  }, [open]);

  const settled = !open && !busy;
  useEffect(() => {
    if (settled) {
      setTab("account");
      onSettled();
    }
  }, [settled, onSettled]);

  // Settings' fields and confirmation go with its tab, as with a close.
  const selectTab = (next: Tab) => {
    if (next !== tab && !busy) {
      onSettled();
    }
    setTab(next);
  };

  useEffect(() => {
    if (!open) {
      return;
    }
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) {
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    const outside = (target: EventTarget | null) => target instanceof Node && !rootRef.current?.contains(target);
    const onPointerDown = (event: PointerEvent) => {
      if (outside(event.target)) {
        setOpen(false);
      }
    };
    // Focus going nowhere, as when the window loses it, fires none.
    const onFocusIn = (event: FocusEvent) => {
      if (outside(event.target)) {
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown, { capture: true });
    document.addEventListener("focusin", onFocusIn);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown, { capture: true });
      document.removeEventListener("focusin", onFocusIn);
    };
  }, [open]);

  return (
    <div
      ref={rootRef}
      data-account-disclosure
      inert={!shown}
      className={`pointer-events-none fixed top-0 right-0 z-30 ${
        large ? "pt-[env(safe-area-inset-top)] pr-[calc(16px+env(safe-area-inset-right))]" : "p-5 sm:p-7"
      }`}
    >
      {/* Mounted with the cards, it fades in ahead of them. */}
      <Reveal show={shown} enterOnMount className="pointer-events-auto relative">
        <button
          ref={buttonRef}
          type="button"
          data-account-button
          aria-label="Account"
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => setOpen((was) => !was)}
          className={`${ROUND_BUTTON.base} transition-colors duration-300 motion-reduce:transition-none forced-colors:bg-[Canvas] ${
            open
              ? "border-cyan-100/40 bg-black/70 text-cyan-100"
              : `${ROUND_BUTTON.rest} hover:border-white/40 hover:text-white`
          } ${large ? ROUND_BUTTON.phone : "-mt-2.5 h-9 w-9"}`}
        >
          <PersonGlyph size={large ? 22 : 18} />
        </button>
        <section
          ref={panelRef}
          id={panelId}
          aria-label="Account"
          hidden={!open}
          // As tall as the window leaves under the button, scrolling past that, as in a desktop zoomed to 400%.
          className={`absolute top-full right-0 mt-2 scroll-py-4 overflow-y-auto overscroll-contain border border-white/15 bg-black/80 p-4 backdrop-blur-md forced-colors:bg-[Canvas] ${
            large
              ? "max-h-[calc(100dvh-80px-env(safe-area-inset-top)-env(safe-area-inset-bottom))] w-[min(18rem,calc(100vw-2rem))]"
              : "max-h-[calc(100dvh-90px)] w-64"
          }`}
        >
          <div role="tablist" aria-label="Account" className={`-mt-2 mb-4 flex ${large ? "-mx-2" : "-mx-1"}`}>
            {TABS.map(({ key, label }, index) => {
              const selected = tab === key;
              return (
                <button
                  key={key}
                  ref={(node) => {
                    tabRefs.current[index] = node;
                  }}
                  type="button"
                  role="tab"
                  id={`${tabsId}-${key}-tab`}
                  aria-selected={selected}
                  aria-controls={`${tabsId}-${key}`}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => selectTab(key)}
                  onKeyDown={(event: KeyboardEvent) => {
                    const next = tabAfterKey(event.key, index, TABS.length);
                    if (next !== null) {
                      event.preventDefault();
                      selectTab(TABS[next].key);
                      tabRefs.current[next]?.focus();
                    }
                  }}
                  className={`relative flex-1 uppercase transition-colors focus:outline-hidden focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-white/60 ${
                    selected ? "text-white/90" : "text-white/45 hover:text-white/80"
                  } ${large ? "h-11 text-xs tracking-[0.25em]" : "h-8 text-[10px] tracking-[0.3em]"}`}
                >
                  {label}
                  {/* Only the selected tab has a line, so forced colors, which draw every border, still mark it. */}
                  {selected && (
                    <span
                      aria-hidden="true"
                      className="absolute inset-x-2 bottom-0 border-b border-cyan-100/50 forced-colors:border-[color:Highlight]"
                    />
                  )}
                </button>
              );
            })}
          </div>
          {TABS.map(({ key }) => (
            <div key={key} role="tabpanel" id={`${tabsId}-${key}`} aria-labelledby={`${tabsId}-${key}-tab`} hidden={tab !== key}>
              {tab === key && (key === "account" ? account : settings)}
            </div>
          ))}
          {status}
        </section>
        {unseen && (
          <p className="sr-only" role="alert">
            {unseen}
          </p>
        )}
      </Reveal>
    </div>
  );
}
