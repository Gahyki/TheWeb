import { useState, type FormEvent } from "react";
import { useServedElsewhere } from "../../crossHost";
import { publicContactEmail } from "../../data/contact";
import { hostRole } from "../../hosts";
import { ROUTE_PATHS } from "../../router";
import { fieldClasses, labelClasses, submitClasses } from "../fields";
import { Eyebrow, Reveal } from "../Reveal";

const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL || "").replace(/\/+$/, "");
const DEFAULT_ERROR = "The contact form is unavailable right now. Please try again later.";

/**
 * Large is the touch variant: 16px text (iOS Safari zooms into anything
 * smaller on focus), 48px+ fields and a full-width submit, and real
 * autocomplete hints so phones can fill name and email.
 */
export function ContactForm({ large = false }: { large?: boolean }) {
  const [status, setStatus] = useState<"idle" | "sending" | "success" | "error">("idle");
  const [errorMessage, setErrorMessage] = useState(DEFAULT_ERROR);
  const [invalidField, setInvalidField] = useState<"name" | "email" | "message" | null>(null);
  const toSite = useServedElsewhere("sun");

  async function submitContactForm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setStatus("sending");
    setErrorMessage(DEFAULT_ERROR);
    setInvalidField(null);

    const form = event.currentTarget;
    const values = new FormData(form);

    try {
      const response = await fetch(`${API_BASE_URL}/api/contact`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: values.get("name"),
          email: values.get("email"),
          // The API rejects CR, so send textarea line breaks as LF only.
          message: String(values.get("message") ?? "").replace(/\r\n?/g, "\n"),
        }),
      });

      if (!response.ok) {
        let responseBody: unknown;
        try {
          responseBody = await response.json();
        } catch {
          setStatus("error");
          return;
        }
        if (typeof responseBody === "object" && responseBody !== null) {
          if ("error" in responseBody && typeof responseBody.error === "string") {
            setErrorMessage(responseBody.error);
          }
          const field = "field" in responseBody ? responseBody.field : null;
          if (field === "name" || field === "email" || field === "message") {
            setInvalidField(field);
            const input = form.elements.namedItem(field);
            if (input instanceof HTMLElement) {
              input.focus();
            }
          }
        }
        setStatus("error");
        return;
      }

      form.reset();
      setStatus("success");
    } catch {
      setStatus("error");
    }
  }

  const host = hostRole(window.location);
  // The API takes messages only from the site. A new tab keeps a registration held on this page; without one, this page goes on to the site's.
  if (host.role === "app" && !toSite) {
    const page = `${host.site}${ROUTE_PATHS.sun}`;
    return (
      <p className={`${large ? "text-sm" : "text-xs"} font-light text-white/60`}>
        Send a message from{" "}
        <a
          href={page}
          target="_blank"
          rel="noopener noreferrer"
          className="text-cyan-100/70 transition-colors hover:text-white focus:outline-hidden focus-visible:ring-1 focus-visible:ring-white/60"
        >
          {new URL(page).host}
          {ROUTE_PATHS.sun} (opens a new tab)
        </a>
        .
      </p>
    );
  }

  return (
    <form
      className={`flex flex-col ${large ? "gap-4" : "gap-3"}`}
      autoComplete="off"
      onSubmit={submitContactForm}
    >
      <label className={labelClasses(large)}>
        Name
        <input
          name="name"
          autoComplete={large ? "name" : "off"}
          maxLength={100}
          required
          aria-invalid={invalidField === "name" || undefined}
          className={fieldClasses(large)}
        />
      </label>
      <label className={labelClasses(large)}>
        Email
        <input
          name="email"
          type="text"
          inputMode="email"
          autoComplete={large ? "email" : "off"}
          maxLength={254}
          required
          aria-invalid={invalidField === "email" || undefined}
          className={fieldClasses(large)}
        />
      </label>
      <label className={labelClasses(large)}>
        Message
        <textarea
          name="message"
          autoComplete="off"
          rows={4}
          minLength={10}
          maxLength={5000}
          required
          aria-invalid={invalidField === "message" || undefined}
          className={fieldClasses(large)}
        />
      </label>
      <button
        type="submit"
        disabled={status === "sending"}
        className={submitClasses(large)}
      >
        {status === "sending" ? "Sending…" : "Send message"}
      </button>
      {/* Persistent live region: toggling text (not the element) so screen readers announce it. */}
      <p
        className={`${large ? "text-sm" : "text-xs"} font-light text-cyan-100/80`}
        role="status"
        aria-live="polite"
      >
        {status === "success" ? "Thanks, your message was sent." : null}
      </p>
      {status === "error" && (
        <p className={`${large ? "text-sm" : "text-xs"} font-light text-red-200/80`} role="alert">
          {errorMessage}
        </p>
      )}
    </form>
  );
}

export function ContactPanel() {
  return (
    <div className="flex h-full flex-col justify-center gap-5">
      <Reveal i={0}>
        <Eyebrow>Contact</Eyebrow>
      </Reveal>
      <Reveal i={1}>
        <h2 className="text-3xl font-extralight tracking-wide text-white">
          Curiosity makes good company.
        </h2>
      </Reveal>
      <Reveal i={2}>
        <p className="max-w-md text-sm font-light leading-relaxed text-white/60">
          I'm always interested in thoughtful work, interesting problems, and ideas worth
          exploring.
        </p>
      </Reveal>
      <Reveal i={3}>
        <ContactForm />
      </Reveal>
      <Reveal i={4}>
        <p className="text-xs font-light text-white/40">
          {publicContactEmail ? (
            <>
              Prefer email?{" "}
              <a
                href={`mailto:${publicContactEmail}`}
                className="text-cyan-100/70 transition-colors hover:text-white"
              >
                {publicContactEmail}
              </a>
            </>
          ) : (
            "Email address coming soon."
          )}
        </p>
      </Reveal>
    </div>
  );
}
