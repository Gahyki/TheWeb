import { Component, type LazyExoticComponent, lazy, type ReactNode, Suspense, useState } from "react";
import { useSiteStore } from "../../state/store";
import { loadOrReloadOnce } from "./chunkReload";
import type SignInDialog from "./SignInDialog";

let signInDialog: LazyExoticComponent<typeof SignInDialog> | undefined;

function signInDialogForThisOpen() {
  signInDialog ??= lazy(() =>
    loadOrReloadOnce(
      () => import("./SignInDialog"),
      () => useSiteStore.getState().blackHole !== "off",
    ).catch((error: unknown) => {
      signInDialog = undefined;
      throw error;
    }),
  );
  return signInDialog;
}

class ChunkBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? null : this.props.children;
  }
}

function SignInChunk({ shown }: { shown: boolean }) {
  const [Dialog] = useState(signInDialogForThisOpen);
  const [opener] = useState(() => document.activeElement);
  return (
    <ChunkBoundary>
      <Suspense fallback={null}>
        <Dialog shown={shown} opener={opener} />
      </Suspense>
    </ChunkBoundary>
  );
}

/** The sign-in screen over the black hole; the form appears once it forms. */
export function SignInLayer() {
  const blackHole = useSiteStore((state) => state.blackHole);
  const started = useSiteStore((state) => state.moving || state.blackHole === "formed");
  const available = useSiteStore((state) => state.signInAvailable);
  if (blackHole === "off" || !started || !available) {
    return null;
  }
  return <SignInChunk shown={blackHole === "formed"} />;
}
