import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { MeResponse } from "../server/registrationContract.js";
import "./style.css";

type View =
  | { step: "loading" }
  | { step: "unavailable" }
  | { step: "signedIn"; me: MeResponse; busy: boolean; error?: string };

const isMe = (body: unknown): body is MeResponse =>
  typeof body === "object" &&
  body !== null &&
  typeof (body as MeResponse).email === "string" &&
  ((body as MeResponse).role === "owner" || (body as MeResponse).role === "member");

const toSignIn = () => window.location.replace("/void");

function Sandbox() {
  const [view, setView] = useState<View>({ step: "loading" });

  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/me", { signal: controller.signal })
      .then(async (response) => {
        if (response.status === 401 || response.status === 403) {
          toSignIn();
          return;
        }
        const body: unknown = await response.json();
        setView(response.status === 200 && isMe(body) ? { step: "signedIn", me: body, busy: false } : { step: "unavailable" });
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setView({ step: "unavailable" });
        }
      });
    return () => controller.abort();
  }, []);

  const signOut = async (me: MeResponse) => {
    setView({ step: "signedIn", me, busy: true });
    // Better Auth checks the Origin, and the API takes only JSON bodies.
    const signedOut = await fetch("/api/auth/sign-out", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    }).then(
      (response) => response.status === 200,
      () => false,
    );
    if (signedOut) {
      toSignIn();
      return;
    }
    setView({ step: "signedIn", me, busy: false, error: "Sign-out failed. Try again." });
  };

  return (
    <main>
      <a href="/">gahyki</a>
      <h1>Sandbox</h1>
      {view.step === "signedIn" ? (
        <>
          <dl>
            <dt>Signed in as</dt>
            <dd>{view.me.email}</dd>
            <dt>Role</dt>
            <dd>{view.me.role === "owner" ? "Owner" : "Member"}</dd>
          </dl>
          <button
            type="button"
            aria-disabled={view.busy}
            onClick={() => {
              if (!view.busy) {
                void signOut(view.me);
              }
            }}
          >
            Sign out
          </button>
          <p role="status">{view.busy ? "Signing out…" : ""}</p>
          {view.error && <p role="alert">{view.error}</p>}
        </>
      ) : (
        <p role="status">{view.step === "loading" ? "Loading…" : "Sign-in is unavailable."}</p>
      )}
    </main>
  );
}

const root = document.getElementById("root");
if (!root) {
  throw new Error("The React root element is missing.");
}
createRoot(root).render(
  <StrictMode>
    <Sandbox />
  </StrictMode>,
);
