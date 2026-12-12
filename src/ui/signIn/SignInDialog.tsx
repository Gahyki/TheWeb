import { type FormEvent, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { signInBeside, useSiteStore } from "../../state/store";
import { fieldClasses, labelClasses, submitClasses } from "../fields";
import { Reveal } from "../Reveal";
import { createOwnerSignIn, MESSAGES, type SignInState } from "./ownerSignIn";

/** A step's state without its error, invalid field, or notice. */
function withoutMessages(state: SignInState): SignInState {
  return state.step === "signedIn" ? { step: state.step, email: state.email } : { step: state.step };
}

/** Where a step starts: Email until it holds text, then Password; the Code field; Sign out. */
function firstControl(root: HTMLElement | null) {
  const email = root?.querySelector<HTMLInputElement>('[name="email"]');
  if (email) {
    return email.value === "" ? email : root?.querySelector<HTMLElement>('[name="password"]');
  }
  return root?.querySelector<HTMLElement>('[name="code"], [data-sign-out]');
}

/** The owner's sign-in: non-modal, so the tabs, the pill, and Escape all close it. */
export default function SignInDialog({ shown, opener }: { shown: boolean; opener: Element | null }) {
  const large = useSiteStore((state) => state.isMobile);
  const beside = useSiteStore(signInBeside);
  const reducedMotion = useSiteStore((state) => state.reducedMotion);
  const errorId = useId();
  const emailId = useId();
  const hintId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const revealed = useRef(false);
  const [flow] = useState(() => createOwnerSignIn());
  const checking = useRef<AbortController | null>(null);
  const [state, setState] = useState(() => flow.state);
  const [progress, setProgress] = useState<string | null>(null);
  const busy = progress !== null;
  const busyRef = useRef(false);
  const activitySinceRun = useRef(false);
  const [email, setEmail] = useState("");
  const errorRef = useRef<HTMLParagraphElement>(null);
  const shownStep = useRef(state.step);
  // A new step that focus didn't follow, so the status names it to screen readers instead.
  const [unfollowed, setUnfollowed] = useState<SignInState>();
  const { error } = state;
  const invalid = state.step === "signedIn" ? undefined : state.invalid;
  const notice =
    state.step === "password" ? (
      state.notice
    ) : state === unfollowed ? (
      <span className="sr-only">{state.step === "code" ? MESSAGES.CODE_SHAPE : MESSAGES.SIGNED_IN}</span>
    ) : undefined;

  const run = async (action: () => Promise<SignInState>, label: string) => {
    if (busyRef.current) {
      return;
    }
    busyRef.current = true;
    activitySinceRun.current = false;
    setProgress(label);
    setState(withoutMessages);
    const next = await action();
    busyRef.current = false;
    setProgress(null);
    setState(next);
  };

  const noteActivity = () => {
    activitySinceRun.current = true;
  };

  useEffect(() => {
    const controller = new AbortController();
    checking.current = controller;
    void flow.check(controller.signal).then((next) => {
      if (next) {
        setState(next);
      }
    });
    return () => controller.abort();
  }, [flow]);

  // A new step starts on its first control; a refused field takes focus with its text selected, unless the owner moved or typed while waiting.
  // Before paint: a step change removes the focused control, so focus is on the page until this runs.
  useLayoutEffect(() => {
    const root = rootRef.current;
    const moved = shownStep.current !== state.step;
    shownStep.current = state.step;
    const active = document.activeElement;
    if (!root || !(!active || active === document.body || root.contains(active))) {
      if (moved) {
        setUnfollowed(state);
      }
      return;
    }
    if (moved) {
      firstControl(root)?.focus();
    } else if (state.step !== "signedIn" && state.invalid && !activitySinceRun.current) {
      const field = root.querySelector<HTMLInputElement>(`[name="${state.invalid}"]`);
      field?.focus();
      field?.select();
    }
  }, [state]);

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
      setUnfollowed(undefined);
      const control = firstControl(root);
      control?.focus({ preventScroll: true });
      // On a short window, unlike Email, Password and Sign out start under the tab bar.
      if (control && control.getAttribute("name") !== "email") {
        control.scrollIntoView({ block: "nearest" });
      }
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
    // Uncontrolled, so React never writes the password into the markup.
    const password = new FormData(event.currentTarget).get("password");
    void run(() => flow.signIn(email, typeof password === "string" ? password : ""), "Signing in…");
  };

  const submitCode = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const code = new FormData(event.currentTarget).get("code");
    void run(() => flow.verify(typeof code === "string" ? code : ""), "Signing in…");
  };

  const textSize = large ? "text-sm" : "text-xs";
  const sidewaysPhone = large && beside;
  // Sideways, the column is narrow, so it and its fields pad tighter.
  const field = fieldClasses(large, { tight: sidewaysPhone });
  const described = error ? errorId : undefined;
  // The Code field always reads its hint, once even when the error is the hint.
  const codeDescribed = error === MESSAGES.CODE_SHAPE ? errorId : described ? `${described} ${hintId}` : hintId;

  return (
    <div
      className={`pointer-events-none fixed inset-0 z-20 flex overflow-y-auto ${beside ? "" : "flex-col"} ${
        sidewaysPhone
          ? "pt-[calc(12px+env(safe-area-inset-top))] pb-[calc(var(--tab-bar)+env(safe-area-inset-bottom)+12px)] scroll-pb-[calc(var(--tab-bar)+env(safe-area-inset-bottom)+12px)]"
          : large
            ? "scroll-pb-[calc(var(--tab-bar)+env(safe-area-inset-bottom)+12px)]"
            : ""
      }`}
    >
      <div
        ref={rootRef}
        role="dialog"
        aria-label="Sign in"
        inert={!shown}
        onFocus={noteActivity}
        onInput={noteActivity}
        className={
          beside
            ? `my-auto ml-auto w-[46%] max-w-xl ${sidewaysPhone ? "pl-4 pr-[calc(72px+env(safe-area-inset-right))]" : "px-10"}`
            : // 111px: in a 256px-tall window scrolled to the top, the fields start where the black hole's disk ends.
              "relative mt-auto w-full px-5 pt-[111px] pb-[calc(var(--tab-bar)+env(safe-area-inset-bottom)+20px)]"
        }
      >
        {!beside && (
          <div
            aria-hidden="true"
            className={`scrim absolute inset-0 ${reducedMotion ? "" : "transition-opacity duration-500"} ${
              shown ? "opacity-100" : "opacity-0"
            }`}
          />
        )}
        <div
          className={`relative flex flex-col ${beside ? "" : "mx-auto max-w-xl"} ${large ? "gap-4" : "gap-5"} ${
            shown ? "pointer-events-auto" : ""
          }`}
        >
          <Reveal show={shown} i={0}>
            {state.step === "password" ? (
              // Each step's key: unkeyed, React would reuse the password step's inputs for the next.
              <form
                key="password"
                method="post"
                className={`flex flex-col ${large ? "gap-4" : "gap-3"}`}
                onSubmit={submitCredentials}
                // Typing drops the /api/me check, whose late answer would swap the form away; input while inert is a filler's.
                onInput={() => shown && checking.current?.abort()}
              >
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
                    aria-invalid={invalid === "email" || undefined}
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
                    aria-invalid={invalid === "password" || undefined}
                    aria-describedby={described}
                    className={field}
                  />
                </label>
                <button type="submit" aria-disabled={busy} aria-describedby={described} className={submitClasses(large)}>
                  Sign in
                </button>
              </form>
            ) : state.step === "code" ? (
              <form
                key="code"
                method="post"
                className={`flex flex-col ${large ? "gap-4" : "gap-3"}`}
                onSubmit={submitCode}
              >
                <label className={labelClasses(large)}>
                  Code
                  {/* No inputMode or pattern: backup codes have letters, matched as typed. */}
                  <input
                    name="code"
                    autoComplete="one-time-code"
                    type="text"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    required
                    aria-invalid={invalid === "code" || undefined}
                    aria-describedby={codeDescribed}
                    className={field}
                  />
                </label>
                <p id={hintId} hidden>
                  {MESSAGES.CODE_SHAPE}
                </p>
                <button type="submit" aria-disabled={busy} aria-describedby={described} className={submitClasses(large)}>
                  Verify
                </button>
              </form>
            ) : (
              <div key="signedIn" className={`flex flex-col ${large ? "gap-4" : "gap-3"}`}>
                <div className={labelClasses(large)}>
                  <p>Signed in</p>
                  <p
                    id={emailId}
                    className={`font-light normal-case tracking-normal text-white wrap-anywhere ${
                      large ? "text-base" : "text-sm"
                    }`}
                  >
                    {state.email}
                  </p>
                </div>
                <button
                  type="button"
                  data-sign-out
                  aria-disabled={busy}
                  aria-describedby={described ? `${emailId} ${described}` : emailId}
                  className={submitClasses(large)}
                  onClick={() => void run(() => flow.signOut(), "Signing out…")}
                >
                  Sign out
                </button>
              </div>
            )}
          </Reveal>
          <Reveal show={shown} i={1}>
            <p className={`${textSize} font-light text-cyan-100/80`} role="status" aria-live="polite">
              {progress ?? notice}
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
