import gsap from "gsap";
import {
  type FormEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { type AccountRole, DELETE_CONFIRM, ROLE_LABELS } from "../../contract/registration.js";
import { signInBeside, useSiteStore } from "../../state/store";
import { fieldClasses, labelClasses, submitClasses } from "../fields";
import { AccountDisclosure } from "../landing/AccountDisclosure";
import { AccountSettings } from "../landing/AccountSettings";
import { LandingCards } from "../landing/LandingCards";
import { Reveal } from "../Reveal";
import { PasswordField } from "./PasswordField";
import { createSignIn, MESSAGES, type SignInState, signedInAs } from "./signIn";

type Step = { step: string };

/** The landing's Settings refusing a word other than DELETE_CONFIRM. */
const CONFIRM_REFUSED = `Type ${DELETE_CONFIRM} to confirm.`;

/** The longest the app host holds the form for /api/me; a later answer with an account still goes on to the landing. */
const CHECK_WAIT_SECONDS = 5;
/** How long the hold runs before its status says it is checking: a live line that already has text when it appears may not be read. */
const CHECKING_NOTE_MS = 1_000;

/** One request at a time for a dialog's flow: `run` shows `label` in the status, and the step without its messages, until the next state. */
export function useStepRunner<S extends Step>(initial: () => S, withoutMessages: (state: S) => S) {
  const [state, setState] = useState(initial);
  const [progress, setProgress] = useState<string | null>(null);
  const busyRef = useRef(false);
  const activitySinceRun = useRef(false);

  const run = useCallback(
    async (action: () => Promise<S>, label: string) => {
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
    },
    [withoutMessages],
  );

  const noteActivity = () => {
    activitySinceRun.current = true;
  };

  return { state, setState, progress, busy: progress !== null, run, activitySinceRun, noteActivity };
}

/**
 * A dialog's focus across its steps, which the sign-in and the registration share. Returns a
 * new step that focus didn't follow, so the status names it to screen readers instead.
 */
export function useStepFocus<S extends Step>({
  rootRef,
  errorRef,
  state,
  invalid,
  error,
  shown,
  opener,
  firstControl,
  activitySinceRun,
}: {
  rootRef: RefObject<HTMLDivElement | null>;
  errorRef: RefObject<HTMLParagraphElement | null>;
  state: S;
  invalid: string | undefined;
  error: string | undefined;
  shown: boolean;
  opener: Element | null;
  /** Where a step starts. */
  firstControl: (root: HTMLElement | null) => HTMLElement | null | undefined;
  activitySinceRun: RefObject<boolean>;
}) {
  const revealed = useRef(false);
  // Shown before its step had a control, as while the registration's check is out.
  const awaiting = useRef(false);
  const shownStep = useRef(state.step);
  const [unfollowed, setUnfollowed] = useState<S>();

  // A new step starts on its first control; a refused field takes focus with its text selected, unless the person moved or typed while waiting.
  // Before paint: a step change removes the focused control, so focus is on the page until this runs.
  useLayoutEffect(() => {
    const root = rootRef.current;
    const first = firstControl(root);
    const moved = shownStep.current !== state.step;
    shownStep.current = state.step;
    const active = document.activeElement;
    const ours = !active || active === document.body || Boolean(root?.contains(active));
    // The first control to appear takes the focus the dialog didn't get when shown, if nothing moved it since.
    const late =
      awaiting.current && Boolean(first) && (ours || active === opener || Boolean(active?.closest("[data-scroll-root]")));
    if (first) {
      awaiting.current = false;
    }
    if (!root || !(ours || late)) {
      if (moved) {
        setUnfollowed(state);
      }
      return;
    }
    // A step that comes back with a refused field, as a registration's names or password from its code step, starts on it.
    const refused = invalid ? root.querySelector<HTMLInputElement>(`[name="${invalid}"]`) : null;
    if ((moved || late) && !(moved && refused)) {
      first?.focus();
    } else if (refused && (moved || !activitySinceRun.current)) {
      refused.focus();
      refused.select();
    }
  }, [state, invalid, rootRef, firstControl, activitySinceRun, opener]);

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
      awaiting.current = !control;
      control?.focus({ preventScroll: true });
      // On a short window, unlike Email, Password and Sign out start under the tab bar.
      if (control && control.getAttribute("name") !== "email") {
        control.scrollIntoView({ block: "nearest" });
      }
    }
  }, [shown, opener, rootRef, firstControl]);

  useEffect(() => {
    if (error) {
      errorRef.current?.scrollIntoView({ block: "nearest" });
    }
  }, [error, errorRef]);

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
  }, [opener, rootRef]);

  return unfollowed;
}

/** The dialog's column, beside the black hole or stacked under it: non-modal, so the tabs, the pill, and Escape all close it. Unlabeled, as on the landing, it is no dialog. */
export function DialogColumn({
  label,
  cards = false,
  shown,
  rootRef,
  onActivity,
  heldStatus,
  children,
}: {
  label?: string;
  /** Holds the landing's cards: beside the black hole, the right half of the screen; under it, a wider column. */
  cards?: boolean;
  shown: boolean;
  rootRef: RefObject<HTMLDivElement | null>;
  onActivity: () => void;
  /** A status line outside the column, so screen readers hear it while the column is inert. */
  heldStatus?: string;
  children: ReactNode;
}) {
  const large = useSiteStore((state) => state.isMobile);
  const beside = useSiteStore(signInBeside);
  const reducedMotion = useSiteStore((state) => state.reducedMotion);
  // The landing's chrome has neither the bottom bar nor the back button, but has the Account button at the top right.
  const resumeChrome = useSiteStore((state) => state.landing === null);
  const sidewaysPhone = large && beside;
  // In the phone layout (768px wide or less, or touch), the landing scrolls focus to below the Account button (12px, its 44px, 12px). On a phone on its side the column keeps 68px above and below too: one that fits stays centred on the black hole, and a taller one starts below the button. On a desktop the cards end 16px left of the button, so none is ever under it.
  const sidewaysEdges = resumeChrome
    ? "pt-[calc(12px+env(safe-area-inset-top))] pb-[calc(var(--tab-bar)+env(safe-area-inset-bottom)+12px)]"
    : "pt-[calc(68px+env(safe-area-inset-top))] pb-[calc(68px+env(safe-area-inset-bottom))]";
  return (
    <div
      className={`pointer-events-none fixed inset-0 z-20 flex overflow-y-auto ${beside ? "" : "flex-col"} ${resumeChrome ? "" : "[--tab-bar:0px]"} ${
        large
          ? `${sidewaysPhone ? sidewaysEdges : ""} ${resumeChrome ? "" : "scroll-pt-[calc(68px+env(safe-area-inset-top))]"} scroll-pb-[calc(var(--tab-bar)+env(safe-area-inset-bottom)+12px)]`
          : ""
      }`}
    >
      {heldStatus !== undefined && (
        <p className="sr-only" role="status" aria-live="polite">
          {heldStatus}
        </p>
      )}
      {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useAriaPropsSupportedByRole: a dialog whenever it has a label. */}
      <div
        ref={rootRef}
        role={label ? "dialog" : undefined}
        aria-label={label}
        inert={!shown}
        onFocus={onActivity}
        onInput={onActivity}
        className={
          beside
            ? `my-auto ml-auto ${cards ? "w-1/2" : "w-[46%] max-w-xl"} ${
                sidewaysPhone
                  ? `pl-4 ${resumeChrome ? "pr-[calc(72px+env(safe-area-inset-right))]" : "pr-[calc(16px+env(safe-area-inset-right))]"}`
                  : cards
                    ? // 80px: the Account button's 28px margin, its 36px, and 16px.
                      "py-7 pl-8 pr-20 lg:pl-12"
                    : "px-10"
              }`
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
          className={`relative flex flex-col ${beside ? (cards ? "mx-auto w-full max-w-[46rem]" : "") : `mx-auto ${cards ? "max-w-2xl" : "max-w-xl"}`} ${large ? "gap-4" : "gap-5"} ${
            shown ? "pointer-events-auto" : ""
          }`}
        >
          {children}
        </div>
      </div>
    </div>
  );
}

/** The status line, then the error, if any; `spacing` pads each line. */
export function StatusLines({
  shown,
  status,
  error,
  errorId,
  errorRef,
  alertKey,
  spacing = "",
}: {
  shown: boolean;
  status: ReactNode;
  error: string | undefined;
  errorId: string;
  errorRef: RefObject<HTMLParagraphElement | null>;
  /** A new one mounts the alert again, so the same error is read again. */
  alertKey?: number;
  spacing?: string;
}) {
  const large = useSiteStore((state) => state.isMobile);
  const line = `${large ? "text-sm" : "text-xs"} ${spacing} font-light`;
  return (
    <Reveal show={shown} i={1}>
      <p className={`${line} text-cyan-100/80`} role="status" aria-live="polite">
        {status}
      </p>
      {error && (
        <p key={alertKey} ref={errorRef} id={errorId} className={`${line} text-red-200/80`} role="alert">
          {error}
        </p>
      )}
    </Reveal>
  );
}

/** A step's state without its error, invalid field, or notice. */
function withoutMessages(state: SignInState): SignInState {
  return state.step === "signedIn" ? signedInAs(state) : { step: state.step };
}

/** The app host's landing, which takes over once signed in. */
export type LandingHooks = {
  /** Holds the form until the check at load signs in, or calls onSignedOut when it finds no account or CHECK_WAIT_SECONDS pass. */
  awaitCheck: boolean;
  onSignedIn: () => void;
  /** After Sign out, or a check at load that found no account in time. */
  onSignedOut: () => void;
  /** Signed in, a line in place of the landing: the page going back to an app, or why it can't. */
  instead?: { status: string } | { error: string };
};

/** Where a step starts: Email until it holds text, then Password; the Code field; signed in, Sign out, or on the landing the Apps heading, else the Account button. */
function firstControl(root: HTMLElement | null) {
  const email = root?.querySelector<HTMLInputElement>('[name="email"]');
  if (email) {
    return email.value === "" ? email : root?.querySelector<HTMLElement>('[name="password"]');
  }
  return (
    root?.querySelector<HTMLElement>('[name="code"], [data-sign-out], [data-focus-start]') ??
    document.querySelector<HTMLElement>("[data-account-button]")
  );
}

/** Who is signed in, then Sign out, which reads the email. Off the landing it says "Signed in"; on the landing's Account tab the name, once set, stands above the email. */
function SignedIn({
  email,
  role,
  roleShown,
  name,
  emailId,
  describedBy,
  busy,
  onSignOut,
}: {
  email: string;
  role: AccountRole;
  roleShown: boolean;
  /** The landing's: "" while unset. */
  name?: string;
  emailId: string;
  describedBy: string | undefined;
  busy: boolean;
  onSignOut: () => void;
}) {
  const large = useSiteStore((state) => state.isMobile);
  const value = `font-light normal-case tracking-normal text-white wrap-anywhere ${large ? "text-base" : "text-sm"}`;
  return (
    <div className={`flex flex-col ${large ? "gap-4" : "gap-3"}`}>
      <div className={labelClasses(large)}>
        {name === undefined ? <p>Signed in</p> : name !== "" && <p className={value}>{name}</p>}
        <p id={emailId} className={value}>
          {email}
        </p>
        {roleShown && <p>{ROLE_LABELS[role]}</p>}
      </div>
      <button
        type="button"
        data-sign-out
        aria-disabled={busy}
        aria-describedby={describedBy ? `${emailId} ${describedBy}` : emailId}
        className={submitClasses(large)}
        onClick={onSignOut}
      >
        Sign out
      </button>
    </div>
  );
}

/** The sign-in, for any account. `email` is the Email field's starting text, from a registration; with `landing`, signed in, it is the app host's landing: the account's cards, and the account behind the Account button. */
export default function SignInDialog({
  shown: holeFormed,
  opener,
  email: startEmail = "",
  landing,
}: {
  shown: boolean;
  opener: Element | null;
  email?: string;
  landing?: LandingHooks;
}) {
  const large = useSiteStore((state) => state.isMobile);
  const beside = useSiteStore(signInBeside);
  const errorId = useId();
  const emailId = useId();
  const hintId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const [flow] = useState(() => createSignIn());
  const checking = useRef<AbortController | null>(null);
  const { state, setState, progress, busy, run, activitySinceRun, noteActivity } = useStepRunner(
    () => flow.state,
    withoutMessages,
  );
  const [email, setEmail] = useState(startEmail);
  // False while the app host's hold hides the form. From a registration there is no check to wait for.
  const [released, setReleased] = useState(!landing?.awaitCheck || startEmail !== "");
  const shown = holeFormed && released;
  const waiting = holeFormed && !released;
  const [noteDue, setNoteDue] = useState(false);
  const invalid = state.step === "signedIn" ? undefined : state.invalid;
  const account = state.step === "signedIn" ? state : null;
  const instead = account ? landing?.instead : undefined;
  const error = state.error ?? (instead && "error" in instead ? instead.error : undefined);
  const wasSignedIn = useRef(false);
  // Each refusal of the typed word mounts the alert again, so a repeat is read again; a flow's refusal gets that from `run`.
  const [confirmRefusals, setConfirmRefusals] = useState(0);

  useEffect(() => {
    // From a registration, the new account's form shows even over another session, which its sign-in replaces.
    if (startEmail) {
      return;
    }
    const controller = new AbortController();
    checking.current = controller;
    let holding = landing?.awaitCheck === true;
    // No account, or no answer in time: /sign-in's form.
    const showForm = () => {
      if (holding) {
        holding = false;
        landing?.onSignedOut();
        setReleased(true);
      }
    };
    // In GSAP's time, so a stalled page doesn't run it out.
    const cap = holding ? gsap.delayedCall(CHECK_WAIT_SECONDS, showForm) : null;
    void flow.check(controller.signal).then((next) => {
      if (controller.signal.aborted) {
        return;
      }
      cap?.kill();
      if (next) {
        setState(next);
        setReleased(true);
      } else {
        showForm();
      }
    });
    return () => {
      controller.abort();
      cap?.kill();
    };
  }, [flow, setState, startEmail, landing]);

  useEffect(() => {
    if (!waiting) {
      return;
    }
    const timer = window.setTimeout(() => setNoteDue(true), CHECKING_NOTE_MS);
    return () => window.clearTimeout(timer);
  }, [waiting]);

  // Before paint, so the landing's address and chrome change with the panel.
  useLayoutEffect(() => {
    if (account) {
      wasSignedIn.current = true;
      landing?.onSignedIn();
    } else if (wasSignedIn.current) {
      wasSignedIn.current = false;
      landing?.onSignedOut();
    }
  }, [account, landing]);

  const unfollowed = useStepFocus({
    rootRef,
    errorRef,
    state,
    invalid,
    error,
    shown,
    opener,
    firstControl,
    activitySinceRun,
  });
  const notice =
    state.step === "password" ? (
      state.notice
    ) : state === unfollowed ? (
      <span className="sr-only">{state.step === "code" ? MESSAGES.CODE_SHAPE : MESSAGES.SIGNED_IN}</span>
    ) : undefined;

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

  const sidewaysPhone = large && beside;
  // Sideways, the column is narrow, so it and its fields pad tighter.
  const field = fieldClasses(large, { tight: sidewaysPhone });
  const described = error ? errorId : undefined;
  // The Code field always reads its hint, once even when the error is the hint.
  const codeDescribed = error === MESSAGES.CODE_SHAPE ? errorId : described ? `${described} ${hintId}` : hintId;

  const signOut = () => void run(() => flow.signOut(), "Signing out…");
  const saveName = (first: string, last: string) => void run(() => flow.saveName(first, last), "Saving…");
  const deleteAccount = () =>
    void run(async () => {
      const next = await flow.deleteAccount();
      // The form doesn't offer the email of an account that is gone.
      if (next.step === "password" && next.notice === MESSAGES.ACCOUNT_DELETED) {
        setEmail("");
      }
      return next;
    }, "Deleting the account…");
  // The panel checks the typed word itself; its refusal shows as the flow's do.
  const refuseConfirm = () => {
    setConfirmRefusals((count) => count + 1);
    setState((was) => (was.step === "signedIn" ? { ...signedInAs(was), error: CONFIRM_REFUSED, invalid: "confirm" } : was));
  };
  const dropConfirmRefusal = () =>
    setState((was) => (was.step === "signedIn" && was.invalid === "confirm" ? withoutMessages(was) : was));
  // With no request out, a close or a tab change drops Settings' fields and confirmation, and so a refusal that marked one.
  const dropFieldRefusal = useCallback(
    () => setState((was) => (was.step === "signedIn" && was.invalid ? withoutMessages(was) : was)),
    [setState],
  );
  // On the landing, the account sits behind the Account button, and the column holds the cards.
  const onLanding = landing !== undefined && account !== null && instead === undefined;

  return (
    <>
      {onLanding && (
        <AccountDisclosure
          shown={shown}
          error={error}
          busy={busy}
          onSettled={dropFieldRefusal}
          account={
            <SignedIn
              email={account.email}
              role={account.role}
              roleShown
              name={account.firstName && account.lastName ? `${account.firstName} ${account.lastName}` : ""}
              emailId={emailId}
              describedBy={described}
              busy={busy}
              onSignOut={signOut}
            />
          }
          settings={
            <AccountSettings
              account={account}
              busy={busy}
              errorId={errorId}
              onSave={saveName}
              onDelete={deleteAccount}
              onRefuse={refuseConfirm}
              onCancel={dropConfirmRefusal}
            />
          }
          status={
            // Under both tabs, with no gap while empty.
            <StatusLines
              shown={shown}
              status={progress ?? account.notice}
              error={error}
              errorId={errorId}
              errorRef={errorRef}
              alertKey={confirmRefusals}
              spacing="pt-3 empty:pt-0"
            />
          }
        />
      )}
      <DialogColumn
        label={onLanding ? undefined : "Sign in"}
        cards={onLanding}
        shown={shown}
        rootRef={rootRef}
        onActivity={noteActivity}
        heldStatus={waiting && noteDue ? MESSAGES.CHECKING : ""}
      >
        {!onLanding && (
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
                <PasswordField
                  label="Password"
                  name="password"
                  autoComplete="current-password"
                  large={large}
                  field={field}
                  invalid={invalid === "password"}
                  describedBy={described}
                />
                <button type="submit" aria-disabled={busy} aria-describedby={described} className={submitClasses(large)}>
                  Sign in
                </button>
              </form>
            ) : state.step === "code" ? (
              <form key="code" method="post" className={`flex flex-col ${large ? "gap-4" : "gap-3"}`} onSubmit={submitCode}>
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
              <SignedIn
                key="signedIn"
                email={state.email}
                role={state.role}
                roleShown={state.role !== "owner"}
                emailId={emailId}
                describedBy={described}
                busy={busy}
                onSignOut={signOut}
              />
            )}
          </Reveal>
        )}
        {/* On the landing, still the column's live line: it says Signed in, then Signed out with the form. */}
        <div className={onLanding ? "sr-only" : undefined}>
          <StatusLines
            shown={shown}
            status={onLanding ? MESSAGES.SIGNED_IN : (progress ?? (instead && "status" in instead ? instead.status : notice))}
            error={onLanding ? undefined : error}
            errorId={errorId}
            errorRef={errorRef}
          />
        </div>
        {onLanding && <LandingCards items={account.menu} shown={shown} />}
      </DialogColumn>
    </>
  );
}
