import { type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useSiteStore } from "../../state/store";
import { Reveal } from "../Reveal";
import { ROUND_BUTTON } from "../TopBar";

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
 * The landing's Account button, at the top right in the top bar's row, and the panel of `children` it shows under it.
 * Escape, a click or tap outside, or focus moving to another control closes the panel. A new `error` opens it, so the
 * error shows, when focus is on the button, in the panel or nowhere; elsewhere the panel could cover the focused control,
 * so only screen readers hear the error until the panel opens.
 */
export function AccountDisclosure({ shown, error, children }: { shown: boolean; error: string | undefined; children: ReactNode }) {
  const large = useSiteStore((state) => state.isMobile);
  const panelId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);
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

  useEffect(() => {
    if (!open) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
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
          {children}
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
