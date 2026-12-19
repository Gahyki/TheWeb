import gsap from "gsap";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { INVITE_FRAGMENT, readInviteFragment } from "./contract/registration.js";
import App from "./App";
import { handOffStart, servedElsewhere, takeHandOff } from "./crossHost";
import { hostRole } from "./hosts";
import {
  MOBILE_MEDIA_QUERY,
  REDUCED_MOTION_MEDIA_QUERY,
  SHORT_LANDSCAPE_MEDIA_QUERY,
} from "./mediaQueries";
import { ROUTE_PATHS, routeFromPath } from "./router";
import { useSiteStore } from "./state/store";
import "./style.css";
import { bootLanding } from "./ui/landing/landing";
import { holdContinue, isContinueFragment } from "./ui/signIn/continue";
import { holdInviteToken } from "./ui/signIn/inviteToken";

// Resolve the deep-linked view and device flags before the first render so
// the camera starts in the right place and geometry builds at the right
// density.
const path = bootLanding(window.location);
const route = routeFromPath(path);

// A GSAP frame gap over 100 ms (a stall: shader compiles, mount commits)
// counts as 50 ms, the per-frame cap the glides and orbit clock use. With
// smoothing off, a stall teleports every tween ahead by the full gap in one
// frame — the long-standing "settle, twist" jump. CI's software-rendered
// frames (~300 ms) play flights about 6× slow as a result.
gsap.ticker.lagSmoothing(100, 50);

/**
 * Holds an invite link's token for /sign-in, in memory only (null when damaged, which /sign-in says),
 * and takes the fragment out of the address bar and this history entry.
 */
function takeInvite() {
  const { hash, pathname } = window.location;
  if (!new URLSearchParams(hash.slice(1)).has(INVITE_FRAGMENT)) {
    return;
  }
  const here = routeFromPath(pathname);
  if (here === "blackHole") {
    holdInviteToken(readInviteFragment(hash));
  }
  window.history.replaceState({}, "", ROUTE_PATHS[here]);
}

/**
 * On the app host's /sign-in, holds an app's sign-in request (`#continue=`, see continue.ts) in memory, refused
 * unless it is exactly what authorize wrote, and takes it out of the address bar and this history entry.
 */
function takeContinue() {
  const { hash, pathname } = window.location;
  if (!isContinueFragment(hash) || routeFromPath(pathname) !== "blackHole" || hostRole(window.location).role !== "app") {
    return;
  }
  holdContinue(hash);
  window.history.replaceState({}, "", ROUTE_PATHS.blackHole);
}

/** Sign-in lives on the app host and the resume on the site host: the page for the other host, or null. vercel.json redirects these too. */
function otherHostPage() {
  const origin = servedElsewhere(route);
  if (origin === null) {
    return null;
  }
  const { pathname, search, hash } = window.location;
  // To /sign-in, the fragment carries an invite link's token.
  return route === "blackHole" ? `${origin}${ROUTE_PATHS.blackHole}${hash}` : `${origin}${pathname}${search}`;
}

function start() {
  takeHandOff();
  // Before takeInvite: an invite inside a continue value goes with it, unread.
  takeContinue();
  takeInvite();
  // An invite link opened over this page only changes the fragment.
  window.addEventListener("hashchange", takeInvite);

  // Canonicalize non-canonical deep links (e.g. trailing slash) so history
  // entries always carry the canonical path.
  if (path !== ROUTE_PATHS[route]) {
    window.history.replaceState({}, "", ROUTE_PATHS[route]);
  }

  useSiteStore.setState({
    view: route === "blackHole" ? "overview" : route,
    blackHole: route === "blackHole" ? "collapsing" : "off",
    isMobile: window.matchMedia(MOBILE_MEDIA_QUERY).matches,
    shortLandscape: window.matchMedia(SHORT_LANDSCAPE_MEDIA_QUERY).matches,
    reducedMotion: window.matchMedia(REDUCED_MOTION_MEDIA_QUERY).matches,
    ...handOffStart(route),
  });

  const rootElement = document.getElementById("root");

  if (!rootElement) {
    throw new Error("The React root element is missing.");
  }

  createRoot(rootElement).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

const elsewhere = otherHostPage();
if (elsewhere) {
  window.location.replace(elsewhere);
} else {
  start();
}
