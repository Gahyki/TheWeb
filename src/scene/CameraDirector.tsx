import { useFrame, useThree } from "@react-three/fiber";
import gsap from "gsap";
import { useEffect, useRef } from "react";
import { MathUtils, Vector3 } from "three";
import { openedFromHandOff } from "../crossHost";
import type { SceneState } from "../handOffMarker";
import type { BodyId } from "../state/store";
import { signInBeside, useSiteStore } from "../state/store";
import {
  fitDistance,
  focusElevationOf,
  glide,
  holeComposeDistance,
  holeDistance,
  holeDolly,
  landingAzimuth,
  outwardAzimuth,
  placeCamera,
  settleSide,
  shortestDelta,
} from "./cameraMath";
import { BODY_MAP, BODY_ORDER, OVERVIEW_CAMERA } from "./config";
import {
  FADE_SHARE,
  FLIGHT_SECONDS,
  INFALL_SECONDS,
  RESTORE_DELAY,
  restoreSeconds,
  signInFormSeconds,
  signInIntroSeconds,
} from "./infall";
import {
  cameraState,
  DETERMINISTIC,
  orbitPosition,
  revealOf,
  sceneState,
  sim,
  singularity,
  singularityAtRest,
} from "./registry";
import { scrollPose } from "./scrollBridge";

const ORIGIN = new Vector3(0, 0, 0);
const TAU = Math.PI * 2;

const INFALL_AT = 1.0;

type CameraProxy = {
  azimuth: number;
  elevation: number;
  radius: number;
  /** 0 = anchored at the transition's start center, 1 = at the target. */
  travel: number;
  /** Strength of the off-center composition that makes room for the UI. */
  off: number;
  truck: number;
  side: number;
};

function sideFor(flags: { isMobile: boolean; shortLandscape: boolean }, hole: boolean): number {
  return (hole ? signInBeside(flags) : !flags.isMobile) ? 1 : 0;
}

export function CameraDirector() {
  const camera = useThree((state) => state.camera);
  const size = useThree((state) => state.size);
  const seq = useSiteStore((state) => state.seq);
  // Portrait screens need a wider pull-back to fit the whole system.
  const overviewRadius = OVERVIEW_CAMERA.radius * (size.width < size.height ? 1.55 : 1);

  const proxyRef = useRef<CameraProxy | null>(null);
  /**
   * The camera center is lerp(from, to, travel). `toId`/`fromId` are LIVE
   * (recomputed per frame, so the camera rides orbiting planets); `from` is
   * the static fallback when no live source applies.
   */
  const anchorRef = useRef<{
    from: Vector3;
    fromId: BodyId | null;
    toId: BodyId | null;
  } | null>(null);
  const vectors = useRef({
    center: new Vector3(),
    to: new Vector3(),
    from: new Vector3(),
    look: new Vector3(),
    right: new Vector3(),
    up: new Vector3(),
    shift: new Vector3(),
  }).current;
  const timeline = useRef<gsap.core.Timeline | null>(null);
  /** Bodies whose moon reveals are currently (partially) lit. */
  const lit = useRef(new Set<BodyId>()).current;
  /**
   * Last off-center compose distance. The return-to-overview flight has no
   * target planet, so the offset unwinds from this frozen value as `off`
   * tweens out — recomputing it would snap the scene on the first frame.
   */
  const lastComposeDistance = useRef(0);
  /** Azimuth captured at arrival; held while settled so rotation stops. */
  const frozenAzimuth = useRef<{ body: BodyId; value: number } | null>(null);
  const holeFraming = useRef(false);
  const glideToHoleCompose = useRef(false);
  const placed = useRef(false);

  // Initialize before the first paint so deep links start already framed.
  if (!proxyRef.current || !anchorRef.current) {
    const initial = useSiteStore.getState();
    const { view: initialView, isMobile, reducedMotion, blackHole } = initial;
    // Opened where the other host's transition ended: start in its end pose, with no settle.
    const landed = openedFromHandOff();
    const proxy: CameraProxy = {
      azimuth: landed ? cameraState.azimuth : OVERVIEW_CAMERA.initialAzimuth,
      elevation: OVERVIEW_CAMERA.elevation,
      radius: overviewRadius * (landed ? 1 : 1.16),
      travel: 0,
      off: 0,
      truck: 0,
      side: sideFor(initial, false),
    };
    const anchor: { from: Vector3; fromId: BodyId | null; toId: BodyId | null } = {
      from: new Vector3(),
      fromId: null,
      toId: null,
    };
    if (initialView !== "overview") {
      anchor.toId = initialView;
      proxy.travel = 1;
      proxy.off = 1;
      proxy.radius = fitDistance(initialView, isMobile) * (landed ? 1 : 1.45);
      proxy.elevation = focusElevationOf(initialView) + (landed ? 0 : 0.22);
      // Deep links start composed; gliding up from zero would pan on load.
      lastComposeDistance.current = BODY_MAP[initialView].focusDistance;
      if (landed) {
        const reveals = revealOf(initialView);
        reveals.orbits.value = 1;
        reveals.moons.value = 1;
        lit.add(initialView);
      } else {
        // The settle tween rotates this offset away; reduced motion skips the
        // tween, so it must start already on the outward azimuth.
        proxy.azimuth =
          outwardAzimuth(initialView, sim.t, isMobile) - (reducedMotion ? 0 : Math.PI * 0.3);
      }
    } else if (blackHole !== "off") {
      const stacked = !signInBeside(initial);
      proxy.radius = holeDistance(stacked) * (landed ? 1 : 1.3);
      proxy.off = 1;
      proxy.truck = 1;
      proxy.side = sideFor(initial, true);
      lastComposeDistance.current = holeComposeDistance(stacked);
      singularity.collapse.value = 1;
      singularity.infall.value = 1;
      if (landed) {
        singularity.horizon.value = 1;
        singularity.disk.value = 1;
      }
      holeFraming.current = true;
      glideToHoleCompose.current = true;
    }
    if (landed) {
      lastComposeDistance.current = cameraState.compose;
    }
    proxyRef.current = proxy;
    anchorRef.current = anchor;
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: overviewRadius is intentionally omitted — transitions must not replay on resize; idle framing tracks it per-frame.
  useEffect(() => {
    const proxy = proxyRef.current;
    const anchor = anchorRef.current;
    if (!proxy || !anchor) {
      return;
    }
    const store = useSiteStore.getState();
    const view = store.view;
    const target: BodyId | null = view === "overview" ? null : view;
    const hole = target === null && store.blackHole !== "off";
    const previousFocused = store.focused;
    const firstLoad = seq === 0;
    const reduced = store.reducedMotion;

    if (firstLoad && openedFromHandOff()) {
      if (target) {
        frozenAzimuth.current = { body: target, value: proxy.azimuth };
      }
      return;
    }

    timeline.current?.kill();
    const tl = gsap.timeline({
      defaults: { ease: "power3.inOut" },
      onComplete: () => {
        // The landing pose is authoritative: freeze the settled rotation
        // target at the azimuth the flight actually reached. Recomputing
        // the outward azimuth after arrival always differs slightly
        // (post-arrival sim drift, prediction residue), and gliding to it
        // reads as the sun pivoting behind the planet.
        if (target) {
          frozenAzimuth.current = { body: target, value: proxy.azimuth };
        }
        // The other host's page starts from here when this one leaves on arrival.
        cameraState.azimuth = proxy.azimuth;
        cameraState.compose = lastComposeDistance.current;
        useSiteStore.getState().arrived(target);
      },
    });
    timeline.current = tl;

    store.setMoving(true);
    store.setUiVisible(false);

    const uiOn = () => useSiteStore.getState().setUiVisible(true);
    const formed = () => useSiteStore.getState().blackHoleFormed();
    const def = target ? BODY_MAP[target] : null;

    // Fade out any moon systems that no longer belong on screen.
    const fadeOutLit = (duration: number) => {
      for (const id of [...lit]) {
        if (id !== target) {
          const reveals = revealOf(id);
          tl.to([reveals.orbits, reveals.moons], {
            value: 0,
            duration,
            ease: "power2.out",
            // Delete only once truly dark — if this tween is killed by an
            // interrupt, the id stays tracked and the next transition
            // fades it again instead of stranding half-lit moons.
            onComplete: () => lit.delete(id),
          }, 0);
        }
      }
    };

    const fadeOutSingularity = (duration: number) => {
      if (singularityAtRest()) {
        return;
      }
      const { collapse, horizon, disk, infall } = singularity;
      if (reduced) {
        tl.to([disk, horizon, collapse, infall], {
          value: 0,
          duration: Math.min(duration, 0.4),
          ease: "power1.out",
        }, 0);
        return;
      }
      tl.to(disk, { value: 0, duration: duration * 0.28, ease: "power2.in" }, 0);
      tl.to(horizon, { value: 0, duration: duration * 0.28, ease: "power2.in" }, duration * 0.11);
      tl.to(collapse, { value: 0, duration: duration * 0.55, ease: "power3.out" }, duration * 0.3);
      tl.to(infall, {
        value: 0,
        duration: restoreSeconds(duration, infall.value),
        ease: "none",
      }, duration * RESTORE_DELAY);
    };

    // Re-solve the static end so the current center is unchanged:
    // lerp(from', to, travel) === center.
    const releaseAnchor = () => {
      if (proxy.travel >= 0.999 || !anchor.toId) {
        anchor.from.copy(vectors.center);
      } else {
        const to = orbitPosition(anchor.toId, vectors.to);
        anchor.from
          .copy(vectors.center)
          .addScaledVector(to, -proxy.travel)
          .divideScalar(1 - proxy.travel);
      }
      anchor.fromId = null;
    };

    const unwindTruck = (duration: number) => {
      if (proxy.truck > 0) {
        tl.to(proxy, { truck: 0, duration, ease: "power2.inOut" }, 0);
      }
    };

    const turnSide = (hole: boolean, position: number, duration: number) => {
      const side = sideFor(store, hole);
      if (proxy.off < 0.001) {
        proxy.side = side;
      } else if (proxy.side !== side) {
        tl.to(proxy, { side, duration, ease: "power2.inOut" }, position);
      }
    };

    const fadeInMoons = (position: number, duration: number) => {
      if (!target || !def || def.moons.length === 0) {
        return;
      }
      const reveals = revealOf(target);
      tl.to(reveals.orbits, { value: 1, duration, ease: "power2.inOut" }, position);
      tl.to(reveals.moons, { value: 1, duration, ease: "power2.inOut" }, position + duration * 0.4);
      lit.add(target);
    };

    if (firstLoad) {
      if (hole) {
        const duration = signInIntroSeconds(reduced);
        tl.to(proxy, { radius: holeDistance(!signInBeside(store)), duration, ease: "power2.out" }, 0);
        tl.to([singularity.horizon, singularity.disk], {
          value: 1,
          duration: duration * 0.8,
          ease: "power2.out",
        }, 0);
        tl.call(formed, [], signInFormSeconds(reduced));
      } else if (!target) {
        // Gentle settle into the overview on first paint.
        tl.to(proxy, {
          radius: overviewRadius,
          duration: reduced ? 0.6 : 2.4,
          ease: "power2.out",
        }, 0);
      } else if (def) {
        // Deep link: already near the body, short settle, no sweep.
        const duration = reduced ? 0.6 : 1.6;
        tl.to(proxy, {
          radius: fitDistance(target, store.isMobile),
          elevation: focusElevationOf(target),
          // Absolute, orbit-predicted landing: the planet keeps moving
          // during the settle, and a relative spin lands on its load-time
          // azimuth — the sun then visibly pivots into place afterward.
          azimuth: proxy.azimuth + shortestDelta(proxy.azimuth, landingAzimuth(target, duration, sim, store.isMobile)),
          duration,
          ease: "power2.out",
        }, 0);
        fadeInMoons(duration * 0.15, duration * 0.5);
        tl.call(uiOn, [], duration * 0.4);
      }
      return () => {
        tl.kill();
      };
    }

    if (hole) {
      holeFraming.current = true;
      if (previousFocused && orbitPosition(previousFocused, vectors.from).distanceTo(vectors.center) < 0.05) {
        anchor.fromId = previousFocused;
        anchor.toId = null;
        proxy.travel = 0;
      }
      const { collapse, horizon, disk, infall } = singularity;
      const stacked = !signInBeside(store);
      const { at: dollyAt, seconds: dolly, truck, holdCompose } = holeDolly(reduced, proxy.off, proxy.truck);
      proxy.truck = truck;
      glideToHoleCompose.current = !holdCompose;
      if (!holdCompose) {
        lastComposeDistance.current = holeComposeDistance(stacked);
      }
      fadeOutLit(reduced ? 0.3 : 0.9);
      if (reduced) {
        tl.to(collapse, { value: 1, duration: 0.4, ease: "power1.out" }, 0);
        tl.to([horizon, disk], { value: 1, duration: 0.4, ease: "power1.out" }, 0.1);
        tl.to(infall, { value: 1, duration: 0.3, ease: "power1.out" }, 0);
        tl.call(formed, [], 0.3);
      } else {
        tl.to(collapse, { value: 1, duration: 1.1, ease: "power3.in" }, 0);
        tl.to(horizon, { value: 1.4, duration: 0.25, ease: "power2.out" }, 1.0);
        tl.to(horizon, { value: 1, duration: 0.6, ease: "power2.inOut" }, 1.25);
        tl.to(disk, { value: 1, duration: 1.4, ease: "power2.out" }, 1.3);
        const fallAt = infall.value > 0 ? 0 : INFALL_AT;
        const fall = INFALL_SECONDS * (1 - infall.value);
        tl.to(infall, { value: 1, duration: fall, ease: "none" }, fallAt);
        tl.call(formed, [], Math.max(1.8, fallAt + fall));
      }
      tl.to(proxy, {
        travel: 0,
        radius: holeDistance(stacked),
        elevation: OVERVIEW_CAMERA.elevation,
        off: 1,
        truck: 1,
        duration: dolly,
        ease: "power2.inOut",
      }, dollyAt);
      turnSide(true, dollyAt, dolly);
      tl.call(releaseAnchor, [], dollyAt);
      tl.to(anchor.from, { x: 0, y: 0, z: 0, duration: dolly * 0.85, ease: "power2.inOut" }, dollyAt);
      if (holdCompose) {
        tl.to(lastComposeDistance, {
          current: holeComposeDistance(stacked),
          duration: dolly,
          ease: "power2.inOut",
        }, dollyAt);
        tl.call(() => {
          glideToHoleCompose.current = true;
        }, [], dollyAt + dolly);
      }
    } else if (!target && holeFraming.current) {
      holeFraming.current = false;
      releaseAnchor();
      if (proxy.travel < 0.001) {
        anchor.toId = null;
      }
      const duration = reduced ? 0.5 : FLIGHT_SECONDS.close;
      fadeOutLit(reduced ? 0.3 : duration * 0.4);
      fadeOutSingularity(duration);
      tl.to(proxy, {
        travel: 0,
        radius: overviewRadius,
        elevation: OVERVIEW_CAMERA.elevation,
        off: 0,
        duration,
        ease: "power2.inOut",
      }, 0);
      tl.to(anchor.from, { x: 0, y: 0, z: 0, duration: duration * 0.85, ease: "power2.inOut" }, 0);
      tl.set(proxy, { truck: 0 }, duration);
    } else if (!target) {
      // Return to the overview — seamless release: keep riding the planet
      // (travel unwinds from its live position) while the static end of the
      // anchor glides to the system center. No reference-frame snap.
      const duration = reduced ? 0.5 : FLIGHT_SECONDS.overview;
      releaseAnchor();
      fadeOutLit(reduced ? 0.3 : duration * 0.4);
      fadeOutSingularity(duration * FADE_SHARE);
      unwindTruck(duration);
      turnSide(false, 0, duration * 0.55);
      // Keep the pull-back modest, and gentler still on large screens —
      // the wide spin read as the whole system lurching.
      const pullBackSpin = window.innerWidth < 1024 ? -Math.PI * 0.45 : -Math.PI * 0.25;
      tl.to(proxy, {
        travel: 0,
        radius: overviewRadius,
        elevation: OVERVIEW_CAMERA.elevation,
        azimuth: `+=${reduced ? 0 : pullBackSpin}`,
        duration,
        ease: "power2.inOut",
      }, 0);
      tl.to(anchor.from, { x: 0, y: 0, z: 0, duration: duration * 0.85, ease: "power2.inOut" }, 0);
      tl.to(proxy, { off: 0, duration: duration * 0.55, ease: "power2.inOut" }, 0);
    } else if (def && previousFocused && previousFocused !== target) {
      // Planet → planet: rise along an arc, rotate, descend. No full
      // round-trip through the overview, and no pass through the planets
      // in between. When the camera sits ON the source planet, ride it
      // live — a frozen snapshot loses its orbital velocity, which shows
      // as a start-of-flight shift on fast movers (Earth, Mars). Mid-gap
      // launches use the snapshot, since no single planet matches.
      const sourcePosition = orbitPosition(previousFocused, vectors.from);
      if (sourcePosition.distanceTo(vectors.center) < 0.05) {
        anchor.fromId = previousFocused;
      } else {
        anchor.fromId = null;
        anchor.from.copy(vectors.center);
      }
      anchor.toId = target;
      proxy.travel = 0;
      const visited = Boolean(store.visited[target]);
      const duration = reduced ? 0.6 : visited ? FLIGHT_SECONDS.hop : FLIGHT_SECONDS.firstHop;
      const landing = shortestDelta(proxy.azimuth, landingAzimuth(target, duration, sim, store.isMobile));
      // Shortest arc — the target is off-screen here, so there is no
      // visible side to honor.
      const spin = reduced ? 0 : landing;
      holeFraming.current = false;
      fadeOutLit(reduced ? 0.3 : duration * 0.3);
      fadeOutSingularity(duration * FADE_SHARE);
      unwindTruck(duration);
      turnSide(false, 0, duration * 0.45);
      tl.to(proxy, {
        radius: overviewRadius * 0.52,
        elevation: 0.72,
        duration: duration * 0.45,
        ease: "power2.inOut",
      }, 0);
      tl.to(proxy, {
        radius: fitDistance(target, store.isMobile),
        elevation: focusElevationOf(target),
        duration: duration * 0.55,
      }, duration * 0.45);
      tl.to(proxy, { travel: 1, azimuth: `+=${spin}`, duration, ease: "power2.inOut" }, 0);
      tl.to(proxy, { off: 0.3, duration: duration * 0.3, ease: "power2.out" }, 0);
      tl.to(proxy, { off: 1, duration: duration * 0.4 }, duration * 0.55);
      fadeInMoons(duration * 0.6, duration * 0.3);
      tl.call(uiOn, [], duration * 0.68);
    } else if (def) {
      // Overview → body: the full ~270° cinematic sweep on first visit.
      // Anchor from the current (static) center so nothing jumps.
      anchor.fromId = null;
      anchor.from.copy(vectors.center);
      anchor.toId = target;
      proxy.travel = 0;
      const visited = Boolean(store.visited[target]);
      const duration = reduced ? 0.5 : visited && singularity.infall.value === 0 ? 1.7 : FLIGHT_SECONDS.arrival;
      const landing = shortestDelta(proxy.azimuth, landingAzimuth(target, duration, sim, store.isMobile));
      // Rotate toward the planet's CURRENT screen side: a planet shown on
      // the left is approached panning right-to-left, and vice versa.
      // screenX ∝ the planet's horizontal screen position for an orbiting
      // camera; screenXSlope is its change per unit azimuth (the sign
      // flips between near and far side). The azimuth direction that
      // drives screenX toward 0 pans the planet to center.
      orbitPosition(target, vectors.look);
      const relX = vectors.look.x - vectors.center.x;
      const relZ = vectors.look.z - vectors.center.z;
      const screenX = relX * Math.sin(proxy.azimuth) - relZ * Math.cos(proxy.azimuth);
      const screenXSlope = relX * Math.cos(proxy.azimuth) + relZ * Math.sin(proxy.azimuth);
      const towardPlanet = -Math.sign(screenX) * Math.sign(screenXSlope);
      const complement = landing - Math.sign(landing || 1) * TAU;
      const directed =
        towardPlanet !== 0 && Math.sign(landing || 1) !== towardPlanet ? complement : landing;
      const spin = reduced ? 0 : directed;
      holeFraming.current = false;
      fadeOutLit(reduced ? 0.3 : duration * 0.3);
      fadeOutSingularity(duration * FADE_SHARE);
      unwindTruck(duration);
      turnSide(false, 0, duration * 0.55);
      // One motion: zoom, rotation, and travel share a single tween and
      // ease, so nothing reads as staged.
      tl.to(proxy, {
        travel: 1,
        azimuth: `+=${spin}`,
        radius: fitDistance(target, store.isMobile),
        elevation: focusElevationOf(target),
        duration,
        ease: "power2.inOut",
      }, 0);
      tl.to(proxy, { off: 1, duration: duration * 0.55, ease: "power2.inOut" }, duration * 0.3);
      fadeInMoons(duration * 0.55, duration * 0.3);
      tl.call(uiOn, [], duration * 0.62);
    }

    return () => {
      tl.kill();
    };
  }, [seq, lit, vectors]);

  useFrame((_, delta) => {
    const proxy = proxyRef.current;
    const anchor = anchorRef.current;
    if (!proxy || !anchor) {
      return;
    }

    const active = timeline.current?.isActive() ?? false;
    const store = useSiteStore.getState();
    if (!active && !store.moving) {
      proxy.side = settleSide(proxy.side, sideFor(store, holeFraming.current), proxy.off, delta);
    }

    // moving flips in the same store commit as a flight-starting click, so
    // this gate closes before the flight effect has even built its timeline
    // — otherwise a few scrub frames snap the center onto the target planet
    // and the flight launches from a corrupted pose.
    if (!active && store.view !== "overview" && !store.moving) {
      // Scroll-driven mode: the page's scroll position scrubs the camera
      // from planet to planet; smoothing absorbs hand-off discontinuities
      // from a just-finished flight.
      // Linear in scroll distance: the visitor's own scrolling is the
      // easing. An extra curve here reads as dead zones at the gap edges.
      const { a, b, p } = scrollPose;
      const eased = p;
      orbitPosition(a, vectors.from);
      orbitPosition(b, vectors.to);
      anchor.from.copy(vectors.from).lerp(vectors.to, eased);
      anchor.fromId = null;
      anchor.toId = null;
      proxy.travel = 0;

      // Settled on a planet, the rotation target FREEZES at the arrival
      // azimuth — endlessly following the orbit means the camera never
      // actually stops rotating, which the label's appearance makes
      // conspicuous. Transitions recompute live targets as before.
      const settledBody = p <= 0.01 ? a : p >= 0.99 ? b : null;
      let targetAzimuth: number;
      if (settledBody) {
        if (frozenAzimuth.current?.body !== settledBody) {
          frozenAzimuth.current = {
            body: settledBody,
            value: outwardAzimuth(settledBody, sim.t, store.isMobile),
          };
        }
        targetAzimuth = frozenAzimuth.current.value;
      } else {
        frozenAzimuth.current = null;
        const azimuthA = outwardAzimuth(a, sim.t, store.isMobile);
        targetAzimuth =
          azimuthA +
          (a === b ? 0 : shortestDelta(azimuthA, outwardAzimuth(b, sim.t, store.isMobile)) * eased);
      }
      const bump = eased * (1 - eased);
      const targetRadius =
        MathUtils.lerp(fitDistance(a, store.isMobile), fitDistance(b, store.isMobile), eased) *
        (1 + 1.3 * bump);
      // Lerp per-body elevations so scrolling into a body with its own
      // focus elevation (the sun) lands exactly where a flight would.
      const targetElevation =
        MathUtils.lerp(focusElevationOf(a), focusElevationOf(b), eased) + 0.55 * bump;
      // Glide between discrete wheel notches: the ~250ms time constant keeps
      // the camera in motion across slow tick cadences instead of easing to
      // a stop after each one. Exponential form stays frame-rate independent.
      // Clamp the step so a render stall reads as a pause, not a jump —
      // an unclamped post-stall delta applies most of the residual at once.
      const smoothing = 1 - Math.exp(-Math.min(delta, 0.05) * 4);
      proxy.azimuth += shortestDelta(proxy.azimuth, targetAzimuth) * smoothing;
      proxy.radius += (targetRadius - proxy.radius) * smoothing;
      proxy.elevation += (targetElevation - proxy.elevation) * smoothing;
      proxy.off += (1 - proxy.off) * smoothing;

      // Moon systems light with their planet and dim as it scrubs away.
      const revealsA = revealOf(a);
      const revealsB = revealOf(b);
      const targetA = 1 - eased;
      const targetB = a === b ? targetA : eased;
      revealsA.orbits.value += (targetA - revealsA.orbits.value) * smoothing;
      revealsA.moons.value += (targetA - revealsA.moons.value) * smoothing;
      revealsB.orbits.value += (targetB - revealsB.orbits.value) * smoothing;
      revealsB.moons.value += (targetB - revealsB.moons.value) * smoothing;
      if (targetA > 0.01) {
        lit.add(a);
      }
      if (targetB > 0.01) {
        lit.add(b);
      }
    } else if (!active) {
      // Idle drift keeps the overview alive between transitions; it would
      // also move deterministic frames, so it stops there. Its step is capped
      // like the clocks': a stall (a first render's compiles) is a pause.
      if (!DETERMINISTIC) {
        const focusedDrift = holeFraming.current || (anchor.toId && proxy.travel > 0.5);
        proxy.azimuth += Math.min(delta, 0.05) * (focusedDrift ? 0.012 : 0.03) * (store.reducedMotion ? 0.15 : 1);
      }
      // Track resize/rotation while idle at the overview so the framing
      // never goes stale waiting for the next navigation.
      if (holeFraming.current) {
        proxy.radius = MathUtils.lerp(
          proxy.radius,
          holeDistance(!signInBeside(store)),
          Math.min(1, delta * 1.5),
        );
      } else if (proxy.travel < 0.01 && proxy.off < 0.01) {
        proxy.radius = MathUtils.lerp(proxy.radius, overviewRadius, Math.min(1, delta * 1.5));
      }
    }

    // Both anchor ends can be LIVE positions: planets keep orbiting the
    // Sun and the camera rides along with them.
    const to = anchor.toId ? orbitPosition(anchor.toId, vectors.to) : ORIGIN;
    const from = anchor.fromId ? orbitPosition(anchor.fromId, vectors.from) : anchor.from;
    vectors.center.lerpVectors(from, to, proxy.travel);

    // Off-center composition distance. In scroll mode it blends between the
    // two planets' focus distances with the scrub — switching at the gap's
    // midpoint would visibly shift the whole scene when they differ
    // (earth→saturn, mars→sun).
    let composeTarget: number | null = null;
    if (holeFraming.current) {
      composeTarget = glideToHoleCompose.current ? holeComposeDistance(!signInBeside(store)) : null;
    } else if (anchor.toId) {
      composeTarget = BODY_MAP[anchor.toId].focusDistance;
    } else if (store.view !== "overview") {
      composeTarget = MathUtils.lerp(
        BODY_MAP[scrollPose.a].focusDistance,
        BODY_MAP[scrollPose.b].focusDistance,
        scrollPose.p,
      );
    }
    if (composeTarget !== null) {
      // Glide, never snap: a flight retargets this the instant it starts,
      // and planets' focus distances differ enough to shift the frame.
      lastComposeDistance.current = glide(lastComposeDistance.current, composeTarget, delta);
    }
    if (!placed.current) {
      // The composition reads the camera's axes from its last frame: give the first frame some to settle from.
      placed.current = true;
      for (let i = 0; i < 3; i += 1) {
        placeCamera(camera, vectors.center, proxy, lastComposeDistance.current, vectors);
        camera.updateMatrix();
      }
    }
    placeCamera(camera, vectors.center, proxy, lastComposeDistance.current, vectors);
    cameraState.azimuth = proxy.azimuth;
    cameraState.compose = lastComposeDistance.current;

    // Test hooks: UI tests read these to assert the camera holds still after
    // every flight (no sun pivot on arrival), and what a hand-off carries.
    let moons = 0;
    for (const id of BODY_ORDER) {
      const reveals = revealOf(id);
      moons = Math.max(moons, reveals.orbits.value, reveals.moons.value);
    }
    vectors.right.set(1, 0, 0).applyQuaternion(camera.quaternion);
    vectors.up.set(0, 1, 0).applyQuaternion(camera.quaternion);
    const hooks = window as unknown as {
      __pose?: {
        azimuth: number;
        radius: number;
        elevation: number;
        view: string;
        moving: boolean;
        moons: number;
        roll: number;
      };
      __scene?: SceneState;
    };
    hooks.__pose = {
      azimuth: proxy.azimuth,
      radius: proxy.radius,
      elevation: proxy.elevation,
      view: store.view,
      moving: store.moving,
      moons,
      roll: Math.atan2(vectors.up.x, vectors.right.x),
    };
    hooks.__scene = sceneState();
  });

  return null;
}
