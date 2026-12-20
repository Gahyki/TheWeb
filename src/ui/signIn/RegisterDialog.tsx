import { type FormEvent, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { NAME_MAX_LENGTH } from "../../contract/registration.js";
import { REGISTER_TITLE, ROUTE_TITLES, routeOf } from "../../router";
import { signInBeside, useSiteStore } from "../../state/store";
import { fieldClasses, labelClasses, submitClasses } from "../fields";
import { Reveal } from "../Reveal";
import {
  dropInviteToken,
  finishedRegistrationOf,
  holdFinishedRegistration,
  registrationFlowOf,
  subscribeRegistration,
} from "./inviteToken";
import { createMemberRegistration, REGISTER_MESSAGES, type RegistrationState } from "./memberRegistration";
import { PasswordField } from "./PasswordField";
import { QrCode } from "./QrCode";
import { DialogColumn, StatusLines, useStepFocus, useStepRunner } from "./SignInDialog";

const CHECKING = "Checking the invite…";
const SETTING_UP = "Setting up…";
const CREATING = "Creating your account…";

/** What shows while the step's request is out: a start, a finish, else a check. */
const sending = (step: RegistrationState["step"]) =>
  step === "password" ? SETTING_UP : step === "code" ? CREATING : CHECKING;

/** A step's state without its error or invalid field; an ended invite keeps its message, which is all it shows. */
function withoutMessages(state: RegistrationState): RegistrationState {
  switch (state.step) {
    case "checking":
      // Try again stays drawn while it runs, so focus stays on it.
      return state.error || state.failed ? { step: "checking", failed: true } : { step: "checking" };
    case "password":
      return { step: "password", email: state.email };
    case "code":
      return { step: "code", email: state.email, totpURI: state.totpURI, setupKey: state.setupKey };
    default:
      return state;
  }
}

/** Where a step starts: the first empty name, else Password; Code; the backup codes; or the step's button. */
function firstControl(root: HTMLElement | null) {
  return root?.querySelector<HTMLElement>("[data-first]");
}

/** "ABCDEFGH" as "ABCD EFGH", for typing into an app by hand. */
const grouped = (key: string) => key.match(/.{1,4}/g)?.join(" ") ?? key;

/**
 * Registration `id`, from an invite link: the names and the password twice, then the authenticator app, then the
 * backup codes. `onSignIn` leaves for the sign-in, with the account's email when there may be one.
 */
export default function RegisterDialog({
  id,
  shown,
  opener,
  onSignIn,
}: {
  id: number;
  shown: boolean;
  opener: Element | null;
  onSignIn: (email?: string) => void;
}) {
  const large = useSiteStore((state) => state.isMobile);
  const beside = useSiteStore(signInBeside);
  const errorId = useId();
  const hintId = useId();
  const scanId = useId();
  const entryId = useId();
  const codesId = useId();
  const keepId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  // The codes, held when finish answers even if the dialog closed while it was out, so a reopened one shows them too.
  const finished = useSyncExternalStore(subscribeRegistration, () => finishedRegistrationOf(id));
  const done = useMemo<RegistrationState | null>(() => finished && { step: "done", ...finished }, [finished]);
  // The link's flow, so a reopened dialog goes on at its step and key; a finished one shows only its codes.
  const [flow] = useState(() => registrationFlowOf(id) ?? createMemberRegistration(null));
  // A request still out from a closed dialog, read with the state this one starts at, so this one shows its answer.
  const [left] = useState(() => {
    const answer = flow.pending;
    return answer && { answer, says: sending(flow.state.step) };
  });
  const runner = useStepRunner<RegistrationState>(() => withoutMessages(flow.state), withoutMessages);
  const { progress, busy, run, activitySinceRun, noteActivity } = runner;
  const state = done ?? runner.state;
  const [copied, setCopied] = useState<{ key: string; says: string }>();
  // Kept while the dialog is open, so a code step that sends it back to the password step keeps them. Opened again, it
  // starts with the ones sent, so a refusal of one marks what was sent.
  const [names, setNames] = useState(() => ({ firstName: "", lastName: "", ...flow.names }));
  const error = state.step === "done" ? undefined : state.error;
  const invalid = state.step === "password" || state.step === "code" ? state.invalid : undefined;

  useEffect(() => {
    document.title = REGISTER_TITLE;
    return () => {
      document.title = ROUTE_TITLES[routeOf(useSiteStore.getState())];
    };
  }, []);

  useEffect(() => {
    if (left) {
      void run(() => left.answer, left.says);
    }
  }, [left, run]);

  // Deferred, so StrictMode's second mount sends the only check.
  useEffect(() => {
    if (finished || flow.state.step !== "checking") {
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => void run(() => flow.check(controller.signal), CHECKING));
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [finished, flow, run]);

  useEffect(() => {
    if (state.step === "ended") {
      dropInviteToken(id);
    }
  }, [state, id]);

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
        ? "Enter your name and choose a password."
        : state.step === "code"
          ? REGISTER_MESSAGES.CODE_SHAPE
          : state.step === "done"
            ? "Your account is ready."
            : undefined;
  const notice = unfollowedSays && <span className="sr-only">{unfollowedSays}</span>;
  const copiedSays = state.step === "code" && copied?.key === state.setupKey ? copied.says : undefined;

  const submitPassword = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    // Uncontrolled, so React never writes the password into the markup.
    const form = new FormData(event.currentTarget);
    const password = form.get("password");
    const repeat = form.get("repeat");
    void run(
      () =>
        flow.setPassword(
          typeof password === "string" ? password : "",
          typeof repeat === "string" ? repeat : "",
          names.firstName,
          names.lastName,
        ),
      SETTING_UP,
    );
  };

  const submitCode = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setCopied(undefined);
    const code = new FormData(event.currentTarget).get("code");
    void run(async () => {
      const next = await flow.confirm(typeof code === "string" ? code : "");
      if (next.step === "done") {
        holdFinishedRegistration(id, { email: next.email, backupCodes: next.backupCodes });
      }
      return next;
    }, CREATING);
  };

  const sidewaysPhone = large && beside;
  const field = fieldClasses(large, { tight: sidewaysPhone });
  const textSize = large ? "text-sm" : "text-xs";
  const text = `${textSize} font-light text-white/70`;
  const value = `font-light normal-case tracking-normal text-white wrap-anywhere ${large ? "text-base" : "text-sm"}`;
  const column = `flex flex-col ${large ? "gap-4" : "gap-3"}`;
  const described = error ? errorId : undefined;
  // A field reads the error, its notes, then its hint, once even when the error is the hint.
  const describe = (hint: string, ...notes: string[]) =>
    [described, ...notes, error === hint ? undefined : hintId].filter(Boolean).join(" ");

  // The step starts on the first field still empty.
  const startsAt = names.firstName === "" ? "firstName" : names.lastName === "" ? "lastName" : "password";
  const nameInput = (name: "firstName" | "lastName", label: string, autoComplete: string) => (
    <label className={labelClasses(large)}>
      {label}
      <input
        name={name}
        data-first={startsAt === name || undefined}
        autoComplete={autoComplete}
        type="text"
        required
        maxLength={NAME_MAX_LENGTH}
        value={names[name]}
        onChange={(event) => setNames((was) => ({ ...was, [name]: event.target.value }))}
        aria-invalid={invalid === name || undefined}
        aria-describedby={described}
        className={field}
      />
    </label>
  );

  const copyKey = (key: string) => {
    // Without the spaces, which some apps refuse.
    navigator.clipboard.writeText(key).then(
      () => setCopied({ key, says: "Setup key copied." }),
      () => setCopied({ key, says: "Couldn't copy the key. Type it instead." }),
    );
  };

  return (
    <DialogColumn label="Create account" shown={shown} rootRef={rootRef} onActivity={noteActivity}>
      <Reveal show={shown} i={0}>
        {state.step === "checking" ? (
          <div key="checking" className={column}>
            {(state.error || state.failed) && (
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
            {nameInput("firstName", "First name", "given-name")}
            {nameInput("lastName", "Last name", "family-name")}
            <PasswordField
              label="Password"
              name="password"
              first={startsAt === "password"}
              autoComplete="new-password"
              large={large}
              field={field}
              invalid={invalid === "password"}
              describedBy={describe(REGISTER_MESSAGES.PASSWORD_LENGTH)}
            />
            <p id={hintId} className={text}>
              {REGISTER_MESSAGES.PASSWORD_LENGTH}
            </p>
            <PasswordField
              label="Repeat password"
              name="repeat"
              autoComplete="new-password"
              large={large}
              field={field}
              invalid={invalid === "repeat"}
              describedBy={described}
            />
            <button type="submit" aria-disabled={busy} aria-describedby={described} className={submitClasses(large)}>
              Continue
            </button>
          </form>
        ) : state.step === "code" ? (
          <form key="code" method="post" className={column} onSubmit={submitCode}>
            <p id={scanId} className={text}>
              Scan this with your authenticator app, or type the setup key into it.
            </p>
            <p id={entryId} className={text}>
              If your authenticator app has an entry for this email from a different QR code or key, such as an earlier try
              or invite, delete it first: only this one works.
            </p>
            <QrCode text={state.totpURI} label="QR code for your authenticator app" />
            <div className={labelClasses(large)}>
              <p>Setup key</p>
              <p className={`${value} font-mono`}>{grouped(state.setupKey)}</p>
            </div>
            {navigator.clipboard && (
              <button type="button" className={submitClasses(large)} onClick={() => copyKey(state.setupKey)}>
                Copy key
              </button>
            )}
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
                aria-describedby={describe(REGISTER_MESSAGES.CODE_SHAPE, scanId, entryId)}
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
              <ul
                data-first
                tabIndex={-1}
                aria-labelledby={codesId}
                aria-describedby={keepId}
                className={`${value} grid w-fit ${sidewaysPhone ? "grid-cols-1" : "grid-cols-2"} gap-x-8 font-mono`}
              >
                {state.backupCodes.map((backupCode) => (
                  <li key={backupCode}>{backupCode}</li>
                ))}
              </ul>
            </div>
            <p id={keepId} className={text}>
              Each works once. Save them now; they aren't shown again.
            </p>
            <button type="button" aria-describedby={keepId} className={submitClasses(large)} onClick={() => onSignIn(state.email)}>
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
              onClick={() => onSignIn(state.email)}
            >
              Sign in
            </button>
          </div>
        )}
      </Reveal>
      <StatusLines shown={shown} status={progress ?? copiedSays ?? notice} error={error} errorId={errorId} errorRef={errorRef} />
    </DialogColumn>
  );
}
