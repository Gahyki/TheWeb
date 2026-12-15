import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { signInBeside, useSiteStore } from "../../state/store";
import { fieldClasses, labelClasses, submitClasses } from "../fields";
import { Reveal } from "../Reveal";
import { dropInviteToken, heldInviteToken } from "./inviteToken";
import { createMemberRegistration, REGISTER_MESSAGES, type RegistrationState } from "./memberRegistration";
import { QrCode } from "./QrCode";
import { DialogColumn, StatusLines, useStepFocus, useStepRunner } from "./SignInDialog";

const CHECKING = "Checking the invite…";

/** A step's state without its error or invalid field; an ended invite keeps its message, which is all it shows. */
function withoutMessages(state: RegistrationState): RegistrationState {
  switch (state.step) {
    case "checking":
      return { step: "checking" };
    case "password":
      return { step: "password", email: state.email };
    case "code":
      return { step: "code", email: state.email, totpURI: state.totpURI, setupKey: state.setupKey };
    default:
      return state;
  }
}

/** Where a step starts: Password, Code, the backup codes, or the step's button. */
function firstControl(root: HTMLElement | null) {
  return root?.querySelector<HTMLElement>("[data-first]");
}

/** "ABCDEFGH" as "ABCD EFGH", for typing into an app by hand. */
const grouped = (key: string) => key.match(/.{1,4}/g)?.join(" ") ?? key;

/**
 * Registration with an invite link: the password twice, then the authenticator app, then the
 * backup codes. `onSignIn` leaves for the sign-in, with the new account's email when there is one.
 */
export default function RegisterDialog({
  shown,
  opener,
  onSignIn,
}: {
  shown: boolean;
  opener: Element | null;
  onSignIn: (email?: string) => void;
}) {
  const large = useSiteStore((state) => state.isMobile);
  const beside = useSiteStore(signInBeside);
  const errorId = useId();
  const hintId = useId();
  const codesId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const [flow] = useState(() => createMemberRegistration(heldInviteToken() ?? ""));
  const { state, progress, busy, run, activitySinceRun, noteActivity } = useStepRunner(
    () => flow.state,
    withoutMessages,
  );
  const error = state.step === "done" ? undefined : state.error;
  const invalid = state.step === "password" || state.step === "code" ? state.invalid : undefined;

  // Deferred, so StrictMode's second mount sends the only check.
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => void run(() => flow.check(controller.signal), CHECKING));
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [flow, run]);

  useEffect(() => {
    if (state.step === "done" || state.step === "ended") {
      dropInviteToken();
    }
  }, [state.step]);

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
  const unfollowedSays =
    state !== unfollowed
      ? undefined
      : state.step === "password"
        ? "Choose a password."
        : state.step === "code"
          ? REGISTER_MESSAGES.CODE_SHAPE
          : state.step === "done"
            ? "Your account is ready."
            : undefined;
  const notice = unfollowedSays && <span className="sr-only">{unfollowedSays}</span>;

  const submitPassword = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    // Uncontrolled, so React never writes the password into the markup.
    const form = new FormData(event.currentTarget);
    const password = form.get("password");
    const repeat = form.get("repeat");
    void run(
      () => flow.setPassword(typeof password === "string" ? password : "", typeof repeat === "string" ? repeat : ""),
      "Setting up…",
    );
  };

  const submitCode = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const code = new FormData(event.currentTarget).get("code");
    void run(() => flow.confirm(typeof code === "string" ? code : ""), "Creating your account…");
  };

  const sidewaysPhone = large && beside;
  const field = fieldClasses(large, { tight: sidewaysPhone });
  const textSize = large ? "text-sm" : "text-xs";
  const text = `${textSize} font-light text-white/70`;
  const value = `font-light normal-case tracking-normal text-white wrap-anywhere ${large ? "text-base" : "text-sm"}`;
  const column = `flex flex-col ${large ? "gap-4" : "gap-3"}`;
  const described = error ? errorId : undefined;
  // A field reads its hint, once even when the error is the hint.
  const withHint = (hint: string) => (error === hint ? errorId : described ? `${described} ${hintId}` : hintId);

  return (
    <DialogColumn label="Create account" shown={shown} rootRef={rootRef} onActivity={noteActivity}>
      <Reveal show={shown} i={0}>
        {state.step === "checking" ? (
          <div key="checking" className={column}>
            {state.error && (
              <button
                type="button"
                data-first
                aria-disabled={busy}
                aria-describedby={described}
                className={submitClasses(large)}
                onClick={() => void run(() => flow.check(), CHECKING)}
              >
                Try again
              </button>
            )}
          </div>
        ) : state.step === "password" ? (
          <form key="password" method="post" className={column} onSubmit={submitPassword}>
            <label className={labelClasses(large)}>
              Email
              {/* Read only: the invite sets it. Password managers save it with the new password. */}
              <input
                name="email"
                autoComplete="username"
                type="text"
                readOnly
                value={state.email}
                className={`${field} read-only:text-white/60`}
              />
            </label>
            <label className={labelClasses(large)}>
              Password
              <input
                name="password"
                data-first
                autoComplete="new-password"
                type="password"
                required
                aria-invalid={invalid === "password" || undefined}
                aria-describedby={withHint(REGISTER_MESSAGES.PASSWORD_LENGTH)}
                className={field}
              />
            </label>
            <p id={hintId} hidden>
              {REGISTER_MESSAGES.PASSWORD_LENGTH}
            </p>
            <label className={labelClasses(large)}>
              Repeat password
              <input
                name="repeat"
                autoComplete="new-password"
                type="password"
                required
                aria-invalid={invalid === "repeat" || undefined}
                aria-describedby={described}
                className={field}
              />
            </label>
            <button type="submit" aria-disabled={busy} aria-describedby={described} className={submitClasses(large)}>
              Continue
            </button>
          </form>
        ) : state.step === "code" ? (
          <form key="code" method="post" className={column} onSubmit={submitCode}>
            <p className={text}>Scan this with your authenticator app, or type the setup key into it.</p>
            <QrCode text={state.totpURI} label="QR code for your authenticator app" />
            <div className={labelClasses(large)}>
              <p>Setup key</p>
              <p className={`${value} font-mono`}>{grouped(state.setupKey)}</p>
            </div>
            <p className={text}>If you scanned a code for this invite before, delete that entry; only this one works.</p>
            <label className={labelClasses(large)}>
              Code
              <input
                name="code"
                data-first
                autoComplete="one-time-code"
                type="text"
                inputMode="numeric"
                autoCorrect="off"
                spellCheck={false}
                required
                aria-invalid={invalid === "code" || undefined}
                aria-describedby={withHint(REGISTER_MESSAGES.CODE_SHAPE)}
                className={field}
              />
            </label>
            <p id={hintId} hidden>
              {REGISTER_MESSAGES.CODE_SHAPE}
            </p>
            <button type="submit" aria-disabled={busy} aria-describedby={described} className={submitClasses(large)}>
              Create account
            </button>
          </form>
        ) : state.step === "done" ? (
          <div key="done" className={column}>
            <p className={value}>Your account is ready.</p>
            <div className={labelClasses(large)}>
              <p id={codesId}>Backup codes</p>
              {/* Focus starts here, not on Sign in, so a second Enter can't skip past the codes. */}
              <ul data-first tabIndex={-1} aria-labelledby={codesId} className={`${value} grid w-fit grid-cols-2 gap-x-8 font-mono`}>
                {state.backupCodes.map((backupCode) => (
                  <li key={backupCode}>{backupCode}</li>
                ))}
              </ul>
            </div>
            <p className={text}>Each works once. Save them now; they aren't shown again.</p>
            <button type="button" className={submitClasses(large)} onClick={() => onSignIn(state.email)}>
              Sign in
            </button>
          </div>
        ) : (
          <div key="ended" className={column}>
            <button
              type="button"
              data-first
              aria-describedby={described}
              className={submitClasses(large)}
              onClick={() => onSignIn()}
            >
              Sign in
            </button>
          </div>
        )}
      </Reveal>
      <StatusLines shown={shown} status={progress ?? notice} error={error} errorId={errorId} errorRef={errorRef} />
    </DialogColumn>
  );
}
