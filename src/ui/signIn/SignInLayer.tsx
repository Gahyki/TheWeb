import { useEffect, useState } from "react";
import { useSiteStore } from "../../state/store";
import SignInDialog from "./SignInDialog";

function SignInScreen() {
  const [opener] = useState(() => document.activeElement);
  const [shown, setShown] = useState(false);
  useEffect(() => setShown(true), []);
  return <SignInDialog shown={shown} opener={opener} />;
}

/** The sign-in screen at /void, over the overview; the form appears just after it mounts. */
export function SignInLayer() {
  const signIn = useSiteStore((state) => state.signIn);
  if (!signIn) {
    return null;
  }
  return <SignInScreen />;
}
