import { useEffect, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { labelClasses, revealClasses, revealRoom } from "../fields";

/**
 * A password field with a button that shows the password as text. It hides again on submit and as the
 * page goes away, so no browser sends, saves or restores it as text; a new step or a closed dialog
 * unmounts it.
 */
export function PasswordField({
  label,
  name,
  autoComplete,
  large,
  field,
  invalid,
  describedBy,
  first = false,
}: {
  label: string;
  name: string;
  autoComplete: "current-password" | "new-password";
  large: boolean;
  /** fieldClasses for the dialog's layout. */
  field: string;
  invalid: boolean;
  describedBy: string | undefined;
  /** Where the registration's step starts. */
  first?: boolean;
}) {
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [revealed, setRevealed] = useState(false);

  useEffect(() => {
    const form = inputRef.current?.form;
    const hide = () => flushSync(() => setRevealed(false));
    form?.addEventListener("submit", hide);
    window.addEventListener("pagehide", hide);
    return () => {
      form?.removeEventListener("submit", hide);
      window.removeEventListener("pagehide", hide);
    };
  }, []);

  return (
    <div className={labelClasses(large)}>
      <label htmlFor={id}>{label}</label>
      <div className="relative">
        {/* Uncontrolled, so React never writes the password into the markup. ::-ms-reveal is Edge's own show button. */}
        <input
          ref={inputRef}
          id={id}
          name={name}
          data-first={first || undefined}
          autoComplete={autoComplete}
          type={revealed ? "text" : "password"}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          required
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy}
          className={`${field} ${revealRoom(large)} [&::-ms-reveal]:hidden`}
        />
        <button
          type="button"
          aria-pressed={revealed}
          aria-controls={id}
          className={revealClasses(large)}
          onClick={() => setRevealed(!revealed)}
        >
          {/* An eye, struck through while the password shows. */}
          <svg
            viewBox="0 0 24 24"
            className={large ? "size-5" : "size-4"}
            fill="none"
            stroke="currentColor"
            strokeWidth={1.5}
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12Z" />
            <circle cx="12" cy="12" r="2.75" />
            {revealed && <path d="M4 20 20 4" />}
          </svg>
          <span className="sr-only">Show {label.toLowerCase()}</span>
        </button>
      </div>
    </div>
  );
}
