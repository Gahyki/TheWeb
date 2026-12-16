import { useState, useSyncExternalStore } from "react";
import { hostRole } from "../../hosts";
import { useSiteStore } from "../../state/store";
import { leaveLanding, showLanding } from "../landing/landing";
import { dropRegistration, shownRegistration, subscribeRegistration } from "./inviteToken";
import RegisterDialog from "./RegisterDialog";
import SignInDialog, { type LandingHooks } from "./SignInDialog";

/** On the app host, a signed-in owner or member stays in this page, on the landing, which holds the form while it loads. */
const landingHooks = (): LandingHooks | undefined =>
  hostRole(window.location).role === "app"
    ? { awaitCheck: useSiteStore.getState().landing !== null, onSignedIn: showLanding, onSignedOut: leaveLanding }
    : undefined;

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
