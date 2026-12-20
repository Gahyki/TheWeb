import { type FormEvent, type KeyboardEvent, useId, useLayoutEffect, useRef, useState } from "react";
import { canDeleteSelf, DELETE_CONFIRM, NAME_MAX_LENGTH } from "../../contract/registration.js";
import { useSiteStore } from "../../state/store";
import { fieldClasses, labelClasses, submitClasses } from "../fields";
import { MESSAGES, type SignedInState } from "../signIn/signIn";
import { confirmsDelete } from "./confirmDelete";

/**
 * The landing's Settings tab: the account's names with Save, then Delete account, which asks for DELETE_CONFIRM typed
 * first; the owner's has a line in its place. Its messages show in the panel's one status and alert, `errorId`.
 */
export function AccountSettings({
  account,
  busy,
  errorId,
  onSave,
  onDelete,
  onRefuse,
  onCancel,
}: {
  account: SignedInState;
  busy: boolean;
  errorId: string;
  onSave: (first: string, last: string) => void;
  onDelete: () => void;
  /** Shows the panel's own refusal of the typed word. */
  onRefuse: () => void;
  /** Drops that refusal with the confirmation. */
  onCancel: () => void;
}) {
  const large = useSiteStore((state) => state.isMobile);
  const noteId = useId();
  const [names, setNames] = useState({ firstName: account.firstName, lastName: account.lastName });
  const [confirming, setConfirming] = useState(false);
  const [seen, setSeen] = useState(account);
  const rootRef = useRef<HTMLDivElement>(null);
  const deleteRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLInputElement>(null);
  const backToDelete = useRef(false);
  // Set by a Save or a confirmation, so only their answer moves focus to a refused field.
  const answerDue = useRef(false);

  // A save shows the names as the server stored them.
  if (account !== seen) {
    setSeen(account);
    if (account.notice === MESSAGES.SAVED) {
      setNames({ firstName: account.firstName, lastName: account.lastName });
    }
  }

  // The panel is outside the dialog's column, so its refused field takes focus here, unless focus moved on meanwhile.
  useLayoutEffect(() => {
    if (busy || !answerDue.current) {
      return;
    }
    answerDue.current = false;
    const field = account.invalid && rootRef.current?.querySelector<HTMLInputElement>(`[name="${account.invalid}"]`);
    const active = document.activeElement;
    if (field && (!active || active === document.body || rootRef.current?.contains(active))) {
      field.focus();
      field.select();
    }
  }, [account, busy]);

  useLayoutEffect(() => {
    if (confirming) {
      confirmRef.current?.focus();
    } else if (backToDelete.current) {
      backToDelete.current = false;
      deleteRef.current?.focus();
    }
  }, [confirming]);

  const cancel = () => {
    backToDelete.current = true;
    setConfirming(false);
    onCancel();
  };

  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    answerDue.current ||= !busy;
    onSave(names.firstName, names.lastName);
  };

  const confirm = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) {
      return;
    }
    const typed = new FormData(event.currentTarget).get("confirm");
    answerDue.current = true;
    if (confirmsDelete(typeof typed === "string" ? typed : "")) {
      onDelete();
    } else {
      onRefuse();
    }
  };

  // Before the panel's own Escape, which would close it: while a delete is out, that close keeps the confirmation.
  const cancelOnEscape = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key === "Escape" && !event.nativeEvent.isComposing && !busy) {
      event.stopPropagation();
      cancel();
    }
  };

  const field = fieldClasses(large);
  const text = `${large ? "text-sm" : "text-xs"} font-light text-white/70`;
  const column = `flex flex-col ${large ? "gap-4" : "gap-3"}`;
  const described = account.error ? errorId : undefined;
  const nameInput = (name: "firstName" | "lastName", label: string, autoComplete: string) => (
    <label className={labelClasses(large)}>
      {label}
      <input
        name={name}
        autoComplete={autoComplete}
        type="text"
        required
        maxLength={NAME_MAX_LENGTH}
        value={names[name]}
        onChange={(event) => setNames((was) => ({ ...was, [name]: event.target.value }))}
        aria-invalid={account.invalid === name || undefined}
        aria-describedby={described}
        className={field}
      />
    </label>
  );

  return (
    <div ref={rootRef} className={`flex flex-col ${large ? "gap-6" : "gap-5"}`}>
      <form method="post" className={column} onSubmit={save}>
        {nameInput("firstName", "First name", "given-name")}
        {nameInput("lastName", "Last name", "family-name")}
        <button type="submit" aria-disabled={busy} aria-describedby={described} className={submitClasses(large)}>
          Save
        </button>
      </form>
      <div className={`border-t border-white/10 ${large ? "pt-6" : "pt-5"}`}>
        {!canDeleteSelf(account.role) ? (
          <p className={text}>The owner account is removed with the owner scripts.</p>
        ) : confirming ? (
          <form method="post" className={column} onSubmit={confirm} onKeyDown={cancelOnEscape}>
            <p id={noteId} className={text}>
              This deletes the account and signs you out. It can't be undone.
            </p>
            <label className={labelClasses(large)}>
              Type {DELETE_CONFIRM}
              <input
                ref={confirmRef}
                name="confirm"
                type="text"
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                aria-invalid={account.invalid === "confirm" || undefined}
                aria-describedby={described ? `${described} ${noteId}` : noteId}
                className={field}
              />
            </label>
            <button
              type="submit"
              aria-disabled={busy}
              aria-describedby={described}
              className={submitClasses(large, { destructive: true })}
            >
              Delete account
            </button>
            <button type="button" aria-disabled={busy} className={submitClasses(large)} onClick={() => !busy && cancel()}>
              Cancel
            </button>
          </form>
        ) : (
          <button
            ref={deleteRef}
            type="button"
            aria-describedby={described}
            className={submitClasses(large, { destructive: true })}
            onClick={() => setConfirming(true)}
          >
            Delete account
          </button>
        )}
      </div>
    </div>
  );
}
