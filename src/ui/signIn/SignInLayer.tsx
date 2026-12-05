import { useEffect, useState } from "react";
import { useSiteStore } from "../../state/store";
import SignInDialog from "./SignInDialog";

function SignInScreen() {
  const [opener] = useState(() => document.activeElement);
  const [shown, setShown] = useState(false);
  useEffect(() => setShown(true), []);
  return <SignInDialog shown={shown} opener={opener} />;
}

/** The sign-in screen over the black hole; the form appears just after it mounts. */
export function SignInLayer() {
  const blackHole = useSiteStore((state) => state.blackHole);
  const started = useSiteStore((state) => state.moving || state.blackHole === "formed");
  if (blackHole === "off" || !started) {
    return null;
  }
  return <SignInScreen />;
}
