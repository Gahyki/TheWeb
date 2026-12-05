import gsap from "gsap";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { isSupabaseConfigured } from "./auth/config";
import {
  MOBILE_MEDIA_QUERY,
  REDUCED_MOTION_MEDIA_QUERY,
  SHORT_LANDSCAPE_MEDIA_QUERY,
} from "./mediaQueries";
import { initialRoute, ROUTE_PATHS } from "./router";
import { useSiteStore } from "./state/store";
import "./style.css";

// Resolve the deep-linked view and device flags before the first render so
// the camera starts in the right place and geometry builds at the right
// density.
const signInAvailable = isSupabaseConfigured();
const route = initialRoute(window.location.pathname, signInAvailable);

// A GSAP frame gap over 100 ms (a stall: shader compiles, mount commits)
// counts as 50 ms, the per-frame cap the glides and orbit clock use. With
// smoothing off, a stall teleports every tween ahead by the full gap in one
// frame — the long-standing "settle, twist" jump. CI's software-rendered
// frames (~300 ms) play flights about 6× slow as a result.
gsap.ticker.lagSmoothing(100, 50);

// Canonicalize non-canonical deep links (e.g. trailing slash) so history
// entries always carry the canonical path.
if (window.location.pathname !== ROUTE_PATHS[route]) {
  window.history.replaceState({}, "", ROUTE_PATHS[route]);
}

useSiteStore.setState({
  view: route === "blackHole" ? "overview" : route,
  blackHole: route === "blackHole" ? "collapsing" : "off",
  isMobile: window.matchMedia(MOBILE_MEDIA_QUERY).matches,
  shortLandscape: window.matchMedia(SHORT_LANDSCAPE_MEDIA_QUERY).matches,
  reducedMotion: window.matchMedia(REDUCED_MOTION_MEDIA_QUERY).matches,
  signInAvailable,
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
