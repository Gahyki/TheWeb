// The app host's landing at "/": the black hole, the signed-in panel and the account's menu, in the page /void loads.
import type { MenuItem } from "../../../server/registrationContract.js";
import { hostRole } from "../../hosts";
import { ROUTE_PATHS, ROUTE_TITLES, routeFromPath } from "../../router";
import { useSiteStore } from "../../state/store";
import { shownRegistration, subscribeRegistration } from "../signIn/inviteToken";

const LANDING_PATH = "/";
const LANDING_TITLE = "Gahyki";

/** True while this page's address is the landing's "/": shown, or loading there. */
const atLanding = () => useSiteStore.getState().landing?.at === LANDING_PATH;

/**
 * The path main.tsx routes by. On the app host, "/" and /void, as the site's sun opens it too, and /void
 * opened again in this page show the black hole with the landing's chrome (no menu yet) until /api/me
 * answers (SignInDialog caps the wait), so a signed-in account doesn't see the form or the resume's tabs
 * first; an invite link's registration ends that at once.
 */
export function bootLanding(location: Location) {
  const landing = location.pathname === LANDING_PATH;
  if (hostRole(location).role !== "app" || (!landing && routeFromPath(location.pathname) !== "blackHole")) {
    return location.pathname;
  }
  useSiteStore.setState({ landing: { at: landing ? LANDING_PATH : "/void", menu: [] } });
  subscribeRegistration(() => {
    if (shownRegistration() !== null && useSiteStore.getState().landing) {
      leaveLanding();
    }
  });
  useSiteStore.subscribe((state, previous) => {
    if (previous.blackHole === "off" && state.blackHole !== "off" && !state.landing && shownRegistration() === null) {
      useSiteStore.setState({ landing: { at: "/void", menu: [] } });
    }
  });
  // Capture, so they run before App's handlers.
  window.addEventListener("popstate", keepLanding, { capture: true });
  window.addEventListener("pageshow", keepLanding, { capture: true });
  return landing ? ROUTE_PATHS.blackHole : location.pathname;
}

/**
 * Back, Forward, a new fragment or a page the browser kept: the landing keeps "/", and a kept one holds
 * and checks /api/me again, as the session may have ended meanwhile; otherwise "/" is /void's sign-in.
 */
function keepLanding(event: PopStateEvent | PageTransitionEvent) {
  if ("persisted" in event && !event.persisted) {
    return;
  }
  if (atLanding()) {
    if (window.location.pathname !== LANDING_PATH) {
      window.history.replaceState({}, "", LANDING_PATH);
    }
    event.stopImmediatePropagation();
    if ("persisted" in event) {
      useSiteStore.setState((state) => ({
        landing: { at: LANDING_PATH, menu: [] },
        landingRechecks: state.landingRechecks + 1,
      }));
    }
  } else if (window.location.pathname === LANDING_PATH) {
    window.history.replaceState({}, "", ROUTE_PATHS.blackHole);
  }
}

/** Signed in on the app host: the landing takes /void's place, in this page and its history entry. */
export function showLanding({ menu }: { menu: readonly MenuItem[] }) {
  useSiteStore.setState({ landing: { at: LANDING_PATH, menu } });
  if (window.location.pathname !== LANDING_PATH) {
    window.history.replaceState({}, "", LANDING_PATH);
  }
  document.title = LANDING_TITLE;
}

/** Signed out, or the check at load found no account in time: /void's sign-in, in place. */
export function leaveLanding() {
  useSiteStore.setState({ landing: null });
  if (window.location.pathname !== ROUTE_PATHS.blackHole) {
    window.history.replaceState({}, "", ROUTE_PATHS.blackHole);
  }
  document.title = ROUTE_TITLES.blackHole;
}
