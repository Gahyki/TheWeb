import { useState, useSyncExternalStore } from "react";
import { useSiteStore } from "../../state/store";
import { dropRegistration, shownRegistration, subscribeRegistration } from "./inviteToken";
import RegisterDialog from "./RegisterDialog";
import SignInDialog from "./SignInDialog";

function SignInScreen({ shown }: { shown: boolean }) {
  const [opener] = useState(() => document.activeElement);
  const held = useSyncExternalStore(subscribeRegistration, shownRegistration);
  // An ended registration drops its token, and stays until its Sign in or a newer link.
  const [registration, setRegistration] = useState(held);
  const [email, setEmail] = useState<string>();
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
  return <SignInDialog shown={shown} opener={opener} email={email} />;
}

/** The sign-in screen over the black hole, or the registration while an invite link's token or its codes are held; the form appears once the hole forms. */
export function SignInLayer() {
  const blackHole = useSiteStore((state) => state.blackHole);
  const started = useSiteStore((state) => state.moving || state.blackHole === "formed");
  if (blackHole === "off" || !started) {
    return null;
  }
  return <SignInScreen shown={blackHole === "formed"} />;
}
