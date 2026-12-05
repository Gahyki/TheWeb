import { useState } from "react";
import { useSiteStore } from "../../state/store";
import SignInDialog from "./SignInDialog";

function SignInScreen({ shown }: { shown: boolean }) {
  const [opener] = useState(() => document.activeElement);
  return <SignInDialog shown={shown} opener={opener} />;
}

/** The sign-in screen over the black hole; the form appears once it forms. */
export function SignInLayer() {
  const blackHole = useSiteStore((state) => state.blackHole);
  const started = useSiteStore((state) => state.moving || state.blackHole === "formed");
  if (blackHole === "off" || !started) {
    return null;
  }
  return <SignInScreen shown={blackHole === "formed"} />;
}
