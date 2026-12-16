// Moving between the site and the app host: the transition plays on the page it starts on, then the other host opens where it ended.
import { useSyncExternalStore } from "react";
import { MARKER, readMarker, writeMarker } from "./handOffMarker";
import { hostRole } from "./hosts";
import { ROUTE_PATHS, type Route, routeOf } from "./router";
import { DETERMINISTIC, resumeScene, sceneState } from "./scene/registry";
import { useSiteStore } from "./state/store";
import { shownRegistration, subscribeRegistration } from "./ui/signIn/inviteToken";

let fromHandOff = false;

let pending: { route: Route; url: string; replace: boolean } | null = null;

/** Set once this page has asked for the other host's, until its next route change: that page may still open until then. */
let left = false;

/** Set with `left`, and cleared by Stop too: while set, this page's scene holds still. */
let holding = false;

/** Whether this page has asked for the other host's and is still waiting for it (see handOff). */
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
  }
  window.history.replaceState({}, "", `${pathname}${search}`);
}

/** Whether this page opened where the other host's transition ended (see takeHandOff). */
export const openedFromHandOff = () => fromHandOff;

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
  left = true;
  holding = true;
  // Without WebGL nothing played here, so the other host's page opens as a direct load.
  window.location[replace ? "replace" : "assign"](state.degraded ? url : `${url}${writeMarker(sceneState())}`);
}

useSiteStore.subscribe(leaveOnceThere);

// The Stop button keeps this page: its scene goes on. A navigation on this page fires this too, while the other
// host's page can still open, so `left` stays set.
window.navigation?.addEventListener("navigateerror", () => {
  holding = false;
});

/**
 * Called on each route change. For a route the other host serves, returns true and goes there once this page's
 * transition to it has ended (replacing this history entry if `replace`); for one served here, returns false.
 */
export function handOff(route: Route, replace: boolean) {
  if (left) {
    // The other host's page hasn't opened, and may still: stop going there (which stops this page's own loads too) and play the new route here.
    window.stop();
    left = false;
    holding = false;
  }
  const origin = servedElsewhere(route);
  pending = origin === null ? null : { route, replace, url: `${origin}${ROUTE_PATHS[route]}` };
  leaveOnceThere();
  return origin !== null;
}
