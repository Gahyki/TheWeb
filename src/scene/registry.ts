import type { Vector3 } from "three";
import type { SceneState } from "../handOffMarker.js";
import { useSiteStore } from "../state/store.js";
import type { BodyDef, SceneBodyId } from "./config.js";
import { BODY_MAP } from "./config.js";
import type { Infall } from "./infall.js";
import { infallOf } from "./infall.js";

/**
 * Visual-regression determinism: loading any route with `?det=1` pins all
 * scene randomness (orbital epoch, shader phases, starfield) and freezes
 * the shader clock, so two loads render pixel-identical frames.
 */
export const DETERMINISTIC =
  typeof window !== "undefined" && new URLSearchParams(window.location.search).has("det");

/** Park–Miller LCG factory: independent streams stay reproducible even
 * when a consumer remounts (a shared stream would shift on re-draw). */
export function seededRandom(initialSeed: number): () => number {
  let seed = Math.max(1, Math.floor(initialSeed) % 2147483647);
  return () => {
    seed = (seed * 48271) % 2147483647;
    return seed / 2147483647;
  };
}

let seed = DETERMINISTIC ? 12345 : Math.floor(Math.random() * 2147483646) + 1;
let sharedRandom = seededRandom(seed);

/** Shared scene stream — material phases and the orbital epoch. */
export function sceneRandom(): number {
  return sharedRandom();
}

/** This page's seed for the scene's random streams. */
export const sceneSeed = () => seed;

/** Simulation clock. `speed` drops near zero under reduced motion. */
export const sim = { t: DETERMINISTIC ? 120 : sceneRandom() * 400, speed: 1 };

/** Shader clock shared by every scene material (one uniform object). */
export const uTime = { value: 0 };

/** How far the accretion disk has turned. */
export const diskTurn = { value: 0 };

/** Where CameraDirector last placed the camera: its angle around the system and its off-center composition's distance. */
export const cameraState = { azimuth: 0, compose: 0 };

export const sceneState = (): SceneState => ({
  seed,
  t: sim.t,
  speed: sim.speed,
  time: uTime.value,
  disk: diskTurn.value,
  azimuth: cameraState.azimuth,
  compose: cameraState.compose,
});

/** Draws on from another page's sceneState(); before the first render, so every later draw matches that page's. */
export function resumeScene(state: SceneState) {
  seed = state.seed;
  sharedRandom = seededRandom(seed);
  // The orbital epoch's draw, which that page made at load.
  sharedRandom();
  sim.t = state.t;
  sim.speed = state.speed;
  uTime.value = state.time;
  diskTurn.value = state.disk;
  cameraState.azimuth = state.azimuth;
  cameraState.compose = state.compose;
}

const fall: Infall = { radius: 0, turn: 0, scale: 1, opacity: 1 };

/** A body's place in the black hole's infall right now; identity at rest. */
export function infallNow(def: BodyDef, out: Infall = fall): Infall {
  return infallOf(def.orbitRadius, singularity.infall.value, useSiteStore.getState().reducedMotion, out);
}

/** A body's live place on its orbit, from the sim clock alone. The camera frames this. */
export function orbitPosition(id: SceneBodyId, out: Vector3): Vector3 {
  const def = BODY_MAP[id];
  const angle = def.phase + sim.t * def.orbitSpeed;
  return out.set(
    Math.cos(angle) * def.orbitRadius,
    0,
    Math.sin(angle) * def.orbitRadius,
  );
}

/** Where a body's mesh is: its orbit position with the infall applied. */
export function computeBodyPosition(id: SceneBodyId, out: Vector3): Vector3 {
  if (singularity.infall.value > 0) {
    const def = BODY_MAP[id];
    const angle = def.phase + sim.t * def.orbitSpeed;
    const { radius, turn } = infallNow(def);
    return out.set(Math.cos(angle + turn) * radius, 0, Math.sin(angle + turn) * radius);
  }
  return orbitPosition(id, out);
}

export type RevealRef = { value: number };
export type BodyReveals = { orbits: RevealRef; moons: RevealRef };

const reveals = new Map<SceneBodyId, BodyReveals>();

/** GSAP tweens these refs; moon materials read them as uniforms. */
export function revealOf(id: SceneBodyId): BodyReveals {
  let entry = reveals.get(id);
  if (!entry) {
    entry = { orbits: { value: 0 }, moons: { value: 0 } };
    reveals.set(id, entry);
  }
  return entry;
}

/** The black hole as refs CameraDirector tweens and the scene reads; all zero at rest. */
export const singularity = {
  collapse: { value: 0 },
  horizon: { value: 0 },
  disk: { value: 0 },
  infall: { value: 0 },
};

/** True while every singularity ref is at rest. */
export function singularityAtRest(): boolean {
  return Object.values(singularity).every((ref) => ref.value === 0);
}
