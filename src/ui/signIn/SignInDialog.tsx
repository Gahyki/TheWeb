import { type FormEvent, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { signInBeside, useSiteStore } from "../../state/store";
import { FIELD_BASE } from "../fields";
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
  const [password, setPassword] = useState("");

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
      (!revealed.current && active === opener);
    revealed.current = true;
    if (free) {
      root?.querySelector<HTMLElement>('[name="email"]')?.focus({ preventScroll: true });
    }
  }, [shown, opener]);

  useLayoutEffect(() => {
    const root = rootRef.current;
    return () => {
      const from = opener;
      const active = document.activeElement;
      const closer = Boolean(active?.closest("[data-closer]"));
      const focusWasOurs = !active || active === document.body || closer || Boolean(root?.contains(active));
      if (!focusWasOurs) {
        return;
      }
      const back =
        from instanceof HTMLElement &&
        from !== document.body &&
        from.isConnected &&
        !from.closest("[data-closer]")
          ? from
          : closer
            ? document.querySelector<HTMLElement>("[data-wordmark]")
            : null;
      queueMicrotask(() => back?.focus({ preventScroll: true }));
    };
  }, [opener]);

  const submitCredentials = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void run(async () => UNAVAILABLE, "Signing in…");
  };

  const fieldClasses = `${FIELD_BASE} ${large ? "px-4 py-3 text-base" : "px-3 py-2 text-sm"}`;
  const labelClasses = `flex flex-col uppercase text-white/50 ${
    large ? "gap-2 text-xs tracking-[0.25em]" : "gap-1 text-[10px] tracking-[0.3em]"
  }`;
  const buttonClasses = `rounded-full border border-white/20 uppercase text-white/80 transition hover:border-white/50 hover:text-white aria-disabled:not-forced-colors:opacity-40 aria-disabled:forced-colors:border-[color:GrayText] aria-disabled:forced-colors:text-[color:GrayText] focus:outline-hidden focus-visible:ring-1 focus-visible:ring-white/60 ${
    large
      ? "h-12 w-full text-xs tracking-[0.3em]"
      : "self-start px-6 py-2 text-[10px] tracking-[0.3em]"
  }`;
  const textSize = large ? "text-sm" : "text-xs";
  const phoneSlot = large && beside;
  const described = error ? errorId : undefined;

  return (
    <div
      className={`pointer-events-none fixed inset-0 z-20 flex overflow-y-auto ${beside ? "" : "flex-col"}`}
      style={
        phoneSlot
          ? {
              paddingTop: "calc(12px + env(safe-area-inset-top))",
              paddingBottom: `calc(${TAB_BAR_PX}px + env(safe-area-inset-bottom) + 12px)`,
            }
          : undefined
      }
    >
      <div
        ref={rootRef}
        role="dialog"
        aria-labelledby={titleId}
        inert={!shown}
        className={beside ? "my-auto ml-auto w-[46%] max-w-xl px-10" : "relative mt-auto w-full px-5 pt-20"}
        style={
          phoneSlot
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
            <form className={`flex flex-col ${large ? "gap-4" : "gap-3"}`} onSubmit={submitCredentials}>
              <label className={labelClasses}>
                Email
                <input
                  name="email"
                  autoComplete="username"
                  type="text"
                  inputMode="email"
                  autoCapitalize="none"
                  spellCheck={false}
                  maxLength={254}
                  required
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  aria-describedby={described}
                  className={fieldClasses}
                />
              </label>
              <label className={labelClasses}>
                Password
                <input
                  name="password"
                  autoComplete="current-password"
                  type="password"
                  required
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  aria-describedby={described}
                  className={fieldClasses}
                />
              </label>
              <button type="submit" aria-disabled={busy} aria-describedby={described} className={buttonClasses}>
                Sign in
              </button>
            </form>
          </Reveal>
          <Reveal show={shown} i={2}>
            <p className={`${textSize} font-light text-cyan-100/80`} role="status" aria-live="polite">
              {progress}
            </p>
            {error && (
              <p id={errorId} className={`${textSize} font-light text-red-200/80`} role="alert">
                {error}
              </p>
            )}
          </Reveal>
        </div>
      </div>
    </div>
  );
}
