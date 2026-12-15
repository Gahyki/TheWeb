import { useState, useSyncExternalStore } from "react";
import { useSiteStore } from "../../state/store";
import { dropRegistration, registrationHeld, subscribeInviteToken } from "./inviteToken";
import RegisterDialog from "./RegisterDialog";
import SignInDialog from "./SignInDialog";

function SignInScreen({ shown }: { shown: boolean }) {
  const [opener] = useState(() => document.activeElement);
  const held = useSyncExternalStore(subscribeInviteToken, registrationHeld);
  // An ended registration drops the token, and stays until its Sign in.
  const [registering, setRegistering] = useState(held);
  const [email, setEmail] = useState<string>();
  if (held && !registering) {
    setRegistering(true);
  }
  if (registering) {
    return (
      <RegisterDialog
        shown={shown}
        opener={opener}
        onSignIn={(next) => {
          dropRegistration();
          setEmail(next);
          setRegistering(false);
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
