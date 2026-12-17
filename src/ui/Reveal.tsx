import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { useSiteStore } from "../state/store";

/** Largest `i` any panel passes to Reveal (GithubPanel's footer). */
const MAX_STAGGER_INDEX = 7;
/** Per-`i` stagger: 45ms steps in, 20ms steps out. Literal so Tailwind emits them. */
const ENTER_DELAY = ["delay-0", "delay-45", "delay-90", "delay-135", "delay-180", "delay-225", "delay-270", "delay-315"];
const EXIT_DELAY = ["delay-0", "delay-20", "delay-40", "delay-60", "delay-80", "delay-100", "delay-120", "delay-140"];

/**
 * Section content materializes out of the light structure: blurred and
 * displaced until the camera arrives, then resolves sharp with a stagger.
 * With `enterOnMount`, content that mounts already shown comes in the same way.
 */
export function Reveal({
  i = 0,
  className = "",
  show,
  enterOnMount = false,
  children,
}: {
  i?: number;
  className?: string;
  show?: boolean;
  enterOnMount?: boolean;
  children: ReactNode;
}) {
  const uiVisible = useSiteStore((state) => state.uiVisible);
  const ref = useRef<HTMLDivElement>(null);
  // With enterOnMount: rendered hidden, that style read before paint, then shown, so it fades in.
  const [entered, setEntered] = useState(!enterOnMount);
  useLayoutEffect(() => {
    if (!entered) {
      ref.current?.getBoundingClientRect();
      setEntered(true);
    }
  }, [entered]);
  const on = (show ?? uiVisible) && entered;
  const reducedMotion = useSiteStore((state) => state.reducedMotion);
  const step = Math.min(Math.max(0, i), MAX_STAGGER_INDEX);
  // Exit keeps a touch of the stagger (reversed feel) so the panel
  // dissolves rather than snapping out. Reduced motion collapses the
  // choreography entirely: content appears and disappears instantly.
  const timing = reducedMotion
    ? "delay-0 duration-0"
    : on
      ? `${ENTER_DELAY[step]} duration-450`
      : `${EXIT_DELAY[step]} duration-400`;
  return (
    <div
      ref={ref}
      className={`transition-[opacity,transform,filter] ease-out ${timing} ${
        on ? "translate-y-0 opacity-100 blur-none" : "translate-y-3 opacity-0 blur-[6px]"
      } ${className}`}
    >
      {children}
    </div>
  );
}

/** A panel's small label; `as="h2"` makes it a heading, and `focusStart` focusable, not a Tab stop, for the sign-in column to start focus on. */
export function Eyebrow({
  as: Tag = "p",
  id,
  focusStart = false,
  children,
}: {
  as?: "p" | "h2";
  id?: string;
  focusStart?: boolean;
  children: ReactNode;
}) {
  return (
    <Tag
      id={id}
      tabIndex={focusStart ? -1 : undefined}
      data-focus-start={focusStart || undefined}
      className="font-mono text-[10px] uppercase tracking-[0.4em] text-cyan-100/50 focus:outline-hidden"
    >
      {children}
    </Tag>
  );
}
