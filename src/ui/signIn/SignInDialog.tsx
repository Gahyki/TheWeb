import { type FormEvent, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { signInBeside, useSiteStore } from "../../state/store";
import { fieldClasses, labelClasses, submitClasses } from "../fields";
import { TAB_BAR_PX } from "../mobile/MobileChrome";
import { Eyebrow, Reveal } from "../Reveal";

type Outcome = { error: string };

const UNAVAILABLE: Outcome = { error: "Sign-in is unavailable." };

/** The owner's sign-in: non-modal, so the tabs, the pill, and Escape all close it. */
export default function SignInDialog({ shown, opener }: { shown: boolean; opener: Element | null }) {
  const large = useSiteStore((state) => state.isMobile);
  const beside = useSiteStore(signInBeside);
  const reducedMotion = useSiteStore((state) => state.reducedMotion);
  const titleId = useId();
  const errorId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const revealed = useRef(false);
  const [progress, setProgress] = useState<string | null>(null);
  const busy = progress !== null;
  const busyRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const errorRef = useRef<HTMLParagraphElement>(null);

  const run = async (action: () => Promise<Outcome>, label: string) => {
    if (busyRef.current) {
      return;
    }
    busyRef.current = true;
    setProgress(label);
    setError(null);
    const next = await action();
    busyRef.current = false;
    setProgress(null);
    setError(next.error);
  };

  useEffect(() => {
    if (!shown) {
      return;
    }
    const root = rootRef.current;
    const active = document.activeElement;
    const free =
      !active ||
      active === document.body ||
      Boolean(root?.contains(active)) ||
      Boolean(active.closest("[data-scroll-root]")) ||
      (!revealed.current && active === opener);
    revealed.current = true;
    if (free) {
      root?.querySelector<HTMLElement>('[name="email"]')?.focus({ preventScroll: true });
    }
  }, [shown, opener]);

  useEffect(() => {
    if (error) {
      errorRef.current?.scrollIntoView({ block: "nearest" });
    }
  }, [error]);

  useLayoutEffect(() => {
    const root = rootRef.current;
    return () => {
      // StrictMode also runs this right after mount, with the hole still open; only a real close hands focus on.
      if (useSiteStore.getState().blackHole !== "off") {
        return;
      }
      const from = opener;
      const active = document.activeElement;
      const closer = Boolean(active?.closest("[data-closer]"));
      const inForm = Boolean(root?.contains(active));
      // Closed before the hole forms, focus can still be in the section scroller, which is leaving.
      const inScroller = Boolean(active?.closest("[data-scroll-root]"));
      const focusWasOurs = !active || active === document.body || closer || inForm || inScroller;
      if (!focusWasOurs) {
        return;
      }
      const back =
        from instanceof HTMLElement &&
        from !== document.body &&
        from.isConnected &&
        !from.closest("[data-closer], [data-scroll-root], [data-sheet]")
          ? from
          : closer || inForm || inScroller
            ? document.querySelector<HTMLElement>("[data-wordmark]")
            : null;
      queueMicrotask(() => back?.focus({ preventScroll: true }));
    };
  }, [opener]);

  const submitCredentials = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void run(async () => UNAVAILABLE, "Signing in…");
  };

  const textSize = large ? "text-sm" : "text-xs";
  const sidewaysPhone = large && beside;
  // Sideways, the column is narrow, so it and its fields pad tighter.
  const field = fieldClasses(large, { tight: sidewaysPhone });
  const clearOfTabBar = `calc(${TAB_BAR_PX}px + env(safe-area-inset-bottom) + 12px)`;
  const described = error ? errorId : undefined;

  return (
    <div
      className={`pointer-events-none fixed inset-0 z-20 flex overflow-y-auto ${beside ? "" : "flex-col"}`}
      style={
        sidewaysPhone
          ? {
              paddingTop: "calc(12px + env(safe-area-inset-top))",
              paddingBottom: clearOfTabBar,
              scrollPaddingBottom: clearOfTabBar,
            }
          : large
            ? { scrollPaddingBottom: clearOfTabBar }
            : undefined
      }
    >
      <div
        ref={rootRef}
        role="dialog"
        aria-labelledby={titleId}
        inert={!shown}
        className={
          beside
            ? `my-auto ml-auto w-[46%] max-w-xl ${sidewaysPhone ? "pl-4" : "px-10"}`
            : "relative mt-auto w-full px-5 pt-20"
        }
        style={
          sidewaysPhone
            ? { paddingRight: "calc(72px + env(safe-area-inset-right))" }
            : beside
              ? undefined
              : { paddingBottom: `calc(${TAB_BAR_PX}px + env(safe-area-inset-bottom) + 20px)` }
        }
      >
        {!beside && (
          <div
            aria-hidden="true"
            className={`absolute inset-0 ${reducedMotion ? "" : "transition-opacity duration-500"} ${
              shown ? "opacity-100" : "opacity-0"
            }`}
            style={{
              background:
                "linear-gradient(to top, rgba(0,0,0,0.92) 0%, rgba(0,0,0,0.78) 55%, rgba(0,0,0,0) 100%)",
            }}
          />
        )}
        <div
          className={`relative flex flex-col ${beside ? "" : "mx-auto max-w-xl"} ${large ? "gap-4" : "gap-5"} ${
            shown ? "pointer-events-auto" : ""
          }`}
        >
          <Reveal show={shown} i={0}>
            <Eyebrow as="h2" id={titleId}>
              Sign in
            </Eyebrow>
          </Reveal>
          <Reveal show={shown} i={1}>
            <form method="post" className={`flex flex-col ${large ? "gap-4" : "gap-3"}`} onSubmit={submitCredentials}>
              <label className={labelClasses(large)}>
                Email
                <input
                  name="email"
                  autoComplete="username"
                  type="text"
                  inputMode="email"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  maxLength={254}
                  required
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  aria-describedby={described}
                  className={field}
                />
              </label>
              <label className={labelClasses(large)}>
                Password
                <input
                  name="password"
                  autoComplete="current-password"
                  type="password"
                  required
                  aria-describedby={described}
                  className={field}
                />
              </label>
              <button type="submit" aria-disabled={busy} aria-describedby={described} className={submitClasses(large)}>
                Sign in
              </button>
            </form>
          </Reveal>
          <Reveal show={shown} i={2}>
            <p className={`${textSize} font-light text-cyan-100/80`} role="status" aria-live="polite">
              {progress}
            </p>
            {error && (
              <p ref={errorRef} id={errorId} className={`${textSize} font-light text-red-200/80`} role="alert">
                {error}
              </p>
            )}
          </Reveal>
        </div>
      </div>
    </div>
  );
}
