import { useState, useSyncExternalStore } from "react";
import { hostRole } from "../../hosts";
import { useSiteStore } from "../../state/store";
import { leaveLanding, showLanding } from "../landing/landing";
import { afterSignIn, CONTINUE_MESSAGES, dropContinue } from "./continue";
import { dropRegistration, shownRegistration, subscribeRegistration } from "./inviteToken";
import RegisterDialog from "./RegisterDialog";
import SignInDialog, { type LandingHooks } from "./SignInDialog";

/**
 * On the app host, any signed-in account stays in this page, on the landing, which holds the form while it loads;
 * with an app's sign-in request held, signing in goes back to that app instead, or says why it can't.
 */
function landingHooks(): LandingHooks | undefined {
  if (hostRole(window.location).role !== "app") {
    return undefined;
  }
  const hooks = { awaitCheck: useSiteStore.getState().landing !== null, onSignedIn: showLanding, onSignedOut: leaveLanding };
  const next = afterSignIn();
  if (next === null) {
    return hooks;
  }
  return "assign" in next
    ? { ...hooks, onSignedIn: () => goBack(next.assign), instead: { status: CONTINUE_MESSAGES.GOING_BACK } }
    : { ...hooks, onSignedIn: () => {}, instead: { error: next.refused } };
}

/** The request is used once: this history entry becomes the landing, so a page the browser kept shows the landing when it comes back. */
function goBack(authorize: string) {
  dropContinue();
  showLanding();
  window.location.assign(authorize);
}

function SignInScreen({ shown }: { shown: boolean }) {
  const [opener] = useState(() => document.activeElement);
  const held = useSyncExternalStore(subscribeRegistration, shownRegistration);
  // An ended registration drops its token, and stays until its Sign in or a newer link.
  const [registration, setRegistration] = useState(held);
  const [email, setEmail] = useState<string>();
  const [landing] = useState(landingHooks);
  if (held !== null && held !== registration) {
    setRegistration(held);
  }
  if (registration !== null) {
    return (
      <RegisterDialog
        key={registration}
        id={registration}
        shown={shown}
        opener={opener}
        onSignIn={(next) => {
          dropRegistration(registration);
          setEmail(next);
          setRegistration(null);
        }}
      />
    );
  }
  return (
    <SignInDialog
      shown={shown}
      opener={opener}
      email={email}
      landing={landing}
    />
  );
}

/** The sign-in screen over the black hole, or the registration while an invite link's token or its codes are held; the form appears once the hole forms. */
export function SignInLayer() {
  const blackHole = useSiteStore((state) => state.blackHole);
  const started = useSiteStore((state) => state.moving || state.blackHole === "formed");
  const rechecks = useSiteStore((state) => state.landingRechecks);
  if (blackHole === "off" || !started) {
    return null;
  }
  return <SignInScreen key={rechecks} shown={blackHole === "formed"} />;
}
