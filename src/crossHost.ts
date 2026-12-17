// Moving between the site and the app host: the transition plays on the page it starts on, then the other host opens where it ended.
import { useSyncExternalStore } from "react";
import { cover, FADE_IN_MS, FADE_OUT_MS, fadeOut, reveal, UNSEEN_STOP_MS, WARM_WAIT_MS } from "./curtain";
import { MARKER, readMarker, writeMarker } from "./handOffMarker";
import { hostRole } from "./hosts";
import { ROUTE_PATHS, type Route, routeOf } from "./router";
import { DETERMINISTIC, resumeScene, sceneState } from "./scene/registry";
import { useSiteStore } from "./state/store";
import { shownRegistration, subscribeRegistration } from "./ui/signIn/inviteToken";
import { warmHost } from "./warmHost";

let fromHandOff = false;

let pending: { route: Route; url: string; replace: boolean } | null = null;

/** Set once this page has asked for the other host's, until its next route change: that page may still open until then. */
let left = false;

/** Set from this page's fade to black before it asks, until Stop or its next route change: while set, its scene holds still. */
let holding = false;

/** Cancels that fade and the wait after it, while they run. */
let stopFade: (() => void) | null = null;

/** The early fetch of the other host's page and files for the last route it serves (see warmHost). */
let warming: Promise<void> = Promise.resolve();

/** How long a page opened from the other host's stays black at most without a frame of its scene, in ms. */
const FIRST_FRAME_WAIT_MS = 4000;

/** Set while a page opened from the other host's is black until its first frame (see sceneShown). */
let firstFrameWait = 0;

/** Set without the Navigation API from this page's ask until UNSEEN_STOP_MS later, when it shows its held scene again. */
let unseenStop = 0;

/** A fade's length, or none under reduced motion. */
const fadeMs = (ms: number) => (useSiteStore.getState().reducedMotion ? 0 : ms);

/** Whether this page is fading out for the other host's page, or has asked for it and is still waiting (see handOff). */
export const leaving = () => holding;

/** When this page opened where the other host's transition ended, draws on from its scene. Takes any marker out of the address bar and this history entry. */
export function takeHandOff() {
  const { hash, pathname, search } = window.location;
  if (!hash.startsWith(MARKER)) {
    return;
  }
  const scene = DETERMINISTIC ? null : readMarker(hash);
  if (scene) {
    fromHandOff = true;
    resumeScene(scene);
    // Black until its scene's first frame (see sceneShown), or for FIRST_FRAME_WAIT_MS at most.
    cover();
    firstFrameWait = window.setTimeout(sceneShown, FIRST_FRAME_WAIT_MS);
  }
  window.history.replaceState({}, "", `${pathname}${search}`);
}

/** Whether this page opened where the other host's transition ended (see takeHandOff). */
export const openedFromHandOff = () => fromHandOff;

/** Called after each frame this page's scene draws: a page opened from the other host's fades in after the first. */
export function sceneShown() {
  if (firstFrameWait) {
    clearTimeout(firstFrameWait);
    firstFrameWait = 0;
    reveal(fadeMs(FADE_IN_MS));
  }
}

/** The store's start for `route` when this page opened where the other host's transition ended, else nothing. */
export function handOffStart(route: Route) {
  if (!fromHandOff || route === "overview") {
    return {};
  }
  if (route === "blackHole") {
    return { blackHole: "formed" as const };
  }
  return { focused: route, uiVisible: true, visited: { [route]: true } };
}

/** Sign-in is the app host's: the site plays the collapse without the form. */
export const signInHere = () => hostRole(window.location).role !== "site";

/** The other host's origin when it serves `route` instead of this page, else null. */
export function servedElsewhere(route: Route) {
  const host = hostRole(window.location);
  if (host.role === "site" && route === "blackHole") {
    return host.app;
  }
  // A held registration keeps every route here, as leaving would lose it.
  if (host.role === "app" && route !== "blackHole" && shownRegistration() === null) {
    return host.site;
  }
  return null;
}

/** Whether the other host serves `route` (see servedElsewhere), kept up to date in a component. */
export function useServedElsewhere(route: Route) {
  useSyncExternalStore(subscribeRegistration, shownRegistration);
  return servedElsewhere(route) !== null;
}

function leaveOnceThere() {
  const state = useSiteStore.getState();
  if (!pending || state.moving || routeOf(state) !== pending.route) {
    return;
  }
  const { url, replace } = pending;
  pending = null;
  holding = true;
  const go = () => {
    stopFade = null;
    left = true;
    if (!window.navigation) {
      unseenStop = window.setTimeout(() => reveal(fadeMs(FADE_IN_MS)), UNSEEN_STOP_MS);
    }
    // Without WebGL nothing played here, so the other host's page opens as a direct load.
    window.location[replace ? "replace" : "assign"](state.degraded ? url : `${url}${writeMarker(sceneState())}`);
  };
  if (state.degraded) {
    go();
  } else {
    const ready = () => Promise.race([warming, new Promise((resolve) => setTimeout(resolve, WARM_WAIT_MS))]);
    stopFade = fadeOut(fadeMs(FADE_OUT_MS), ready, go);
  }
}

useSiteStore.subscribe(leaveOnceThere);

// Without WebGL no frame comes, so nothing stays black, but a fade out goes on to the other host's page.
useSiteStore.subscribe((state, previous) => {
  if (state.degraded && !previous.degraded && !stopFade) {
    reveal(0);
  }
});

// The Stop button keeps this page: its scene goes on. A navigation on this page fires this too, while the other
// host's page can still open, so `left` stays set.
window.navigation?.addEventListener("navigateerror", () => {
  holding = false;
  reveal(fadeMs(FADE_IN_MS));
});

/**
 * Called on each route change. For a route the other host serves, asks for its page's files at once and returns true,
 * then goes there once this page's transition to it has ended, it has faded to black and those files have arrived or
 * WARM_WAIT_MS has passed (replacing this history entry if `replace`); for one served here, returns false.
 */
export function handOff(route: Route, replace: boolean) {
  if (left || stopFade) {
    if (left) {
      // The other host's page hasn't opened, and may still: stop going there (which stops this page's own loads too).
      window.stop();
    }
    // Then play the new route here.
    stopFade?.();
    stopFade = null;
    clearTimeout(unseenStop);
    left = false;
    holding = false;
    reveal(fadeMs(FADE_IN_MS));
  }
  const origin = servedElsewhere(route);
  if (origin !== null && !useSiteStore.getState().degraded) {
    const ownPage = hostRole(window.location).role === "app" ? ROUTE_PATHS.blackHole : ROUTE_PATHS.earth;
    warming = warmHost(origin, ROUTE_PATHS[route], ownPage);
  }
  pending = origin === null ? null : { route, replace, url: `${origin}${ROUTE_PATHS[route]}` };
  leaveOnceThere();
  return origin !== null;
}
