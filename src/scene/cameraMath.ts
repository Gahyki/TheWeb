/** Camera framing math; CameraDirector supplies the live state. */

import type { Camera, Vector3 } from "three";
import type { BodyId } from "../state/store.js";
import { BLACK_HOLE_DISTANCE, BODY_MAP, FOCUS_ELEVATION, SIM_RAMP_RATE } from "./config.js";

const TAU = Math.PI * 2;

/** Shortest signed angular difference, in (-PI, PI]. */
export function shortestDelta(from: number, to: number): number {
  let delta = (to - from) % TAU;
  if (delta > Math.PI) {
    delta -= TAU;
  }
  if (delta <= -Math.PI) {
    delta += TAU;
  }
  return delta;
}

export function focusElevationOf(id: BodyId): number {
  return BODY_MAP[id].focusElevation ?? FOCUS_ELEVATION;
}

/**
 * Focus distance, widened on narrow screens so the whole body — Saturn's
 * rings included — fits the portrait frame.
 */
export function fitDistance(id: BodyId, isMobile: boolean): number {
  return BODY_MAP[id].focusDistance * (isMobile ? 2.1 : 1);
}

/**
 * Azimuth that places the camera on the planet's outward side at sim time
 * `simTime`, looking back toward the system center — so the Sun sits small
 * and distant behind the body instead of photobombing the frame at close
 * range.
 */
export function outwardAzimuth(id: BodyId, simTime: number, isMobile: boolean): number {
  const def = BODY_MAP[id];
  // The sun's projected screen offset scales with orbit/(orbit + camera
  // distance), so a flat bearing constant reads wider on Mars (far orbit,
  // close camera) than on Earth. Normalize per planet to Earth's ratio so
  // the sun lands in the same screen spot from every section. The sun
  // itself has no orbit — any bearing works; keep the base constant.
  let offset = 0.35;
  if (def.orbitRadius > 0) {
    const earth = BODY_MAP.earth;
    const reference = earth.orbitRadius / (earth.orbitRadius + fitDistance("earth", isMobile));
    const ratio = def.orbitRadius / (def.orbitRadius + fitDistance(id, isMobile));
    offset = 0.35 * (reference / ratio);
  }
  return def.phase + simTime * def.orbitSpeed - offset;
}

/**
 * Sim-time the orbits will advance during a flight of this real duration.
 * sim.speed ramps toward 1 (rate SIM_RAMP_RATE) once a flight starts, so
 * predicting with the launch-time speed misses the landing: the sun ends
 * off its centered-behind-the-planet arrangement and the settle glide
 * visibly pivots it into place.
 */
export function simAdvanceDuring(durationSeconds: number, simSpeed: number): number {
  return (
    durationSeconds -
    ((1 - simSpeed) * (1 - Math.exp(-SIM_RAMP_RATE * durationSeconds))) / SIM_RAMP_RATE
  );
}

/**
 * Outward azimuth where a flight launched now, lasting `durationSeconds`,
 * lands. Predicting ahead matters: a flight that aims at the launch-time
 * azimuth lands behind the still-orbiting planet and visibly corrects on
 * arrival.
 */
export function landingAzimuth(
  id: BodyId,
  durationSeconds: number,
  sim: { t: number; speed: number },
  isMobile: boolean,
): number {
  return outwardAzimuth(id, sim.t + simAdvanceDuring(durationSeconds, sim.speed), isMobile);
}

/** Camera distance from the black hole; `stacked` (sign-in under the hole) pulls back to fit the disk. */
export function holeDistance(stacked: boolean): number {
  return BLACK_HOLE_DISTANCE * (stacked ? 1.4 : 1);
}

/** Off-center composition distance for the black hole. */
export function holeComposeDistance(stacked: boolean): number {
  return holeDistance(stacked) / (stacked ? 2.1 : 1);
}

/** On-screen radius, in CSS pixels, of a sphere seen dead-on from `distance` with vertical FOV `fovDeg`. */
export function projectedRadiusPx(
  radius: number,
  distance: number,
  fovDeg: number,
  viewportHeight: number,
): number {
  if (distance <= radius) {
    return Number.POSITIVE_INFINITY;
  }
  const halfAngle = Math.asin(radius / distance);
  return ((Math.tan(halfAngle) / Math.tan((fovDeg * Math.PI) / 360)) * viewportHeight) / 2;
}

/** Smallest sun hit radius: a 44px touch target. */
export const MIN_SUN_HIT_PX = 22;

/** Sun hit radius: a little past its edge, never under MIN_SUN_HIT_PX. */
export function sunHitRadiusPx(projectedRadius: number): number {
  return Math.max(projectedRadius * 1.25, MIN_SUN_HIT_PX);
}

/** Frame-rate independent glide toward `target` (~250ms time constant); a render stall reads as a pause. */
export function glide(current: number, target: number, delta: number): number {
  return current + (target - current) * (1 - Math.exp(-Math.min(delta, 0.05) * 4));
}

/** Idle offset side: set at once while nothing is offset, else glided, so a resize never jumps the frame. */
export function settleSide(side: number, target: number, off: number, delta: number): number {
  if (off < 0.001) {
    return target;
  }
  const next = glide(side, target, delta);
  return Math.abs(target - next) < 0.001 ? target : next;
}

/** Black-hole dolly: with no offset yet (the overview) it slides, since turning rolls the top-down view; else the compose rides the dolly. */
export function holeDolly(
  reduced: boolean,
  off: number,
  truck: number,
): { at: number; seconds: number; truck: number; holdCompose: boolean } {
  const at = reduced ? 0 : 0.7;
  const seconds = reduced ? 0.5 : 2.0;
  return off < 0.001
    ? { at, seconds, truck: 1, holdCompose: false }
    : { at, seconds, truck, holdCompose: true };
}

/** Orbits `camera` around `center`, then aims it off-center by `composeDistance` to leave room for the UI. */
export function placeCamera(
  camera: Camera,
  center: Vector3,
  pose: { azimuth: number; elevation: number; radius: number; off: number; truck: number; side: number },
  composeDistance: number,
  scratch: { look: Vector3; right: Vector3; up: Vector3; shift: Vector3 },
): void {
  const flat = Math.cos(pose.elevation) * pose.radius;
  camera.position.set(
    center.x + flat * Math.cos(pose.azimuth),
    center.y + Math.sin(pose.elevation) * pose.radius,
    center.z + flat * Math.sin(pose.azimuth),
  );
  camera.lookAt(center);
  if (pose.off > 0.001) {
    // Shift the look target so the body composes off-center,
    // leaving room for the section panel.
    scratch.right.setFromMatrixColumn(camera.matrix, 0);
    scratch.up.setFromMatrixColumn(camera.matrix, 1);
    scratch.look.copy(center);
    if (pose.side < 1) {
      // Phone reels overlay the caption on the lower half, so the body
      // sits at ~30% of the screen height: offset k gives a vertical
      // angle atan(k / 2.1) (fitDistance is 2.1x on mobile) against the
      // 25° half-FOV — k = 0.38 puts the center 20% above mid-screen.
      scratch.look.addScaledVector(scratch.up, -composeDistance * 0.38 * pose.off * (1 - pose.side));
    }
    if (pose.side > 0) {
      scratch.look.addScaledVector(scratch.right, composeDistance * 0.21 * pose.off * pose.side);
    }
    if (pose.truck > 0) {
      scratch.shift.subVectors(scratch.look, center);
      camera.position.addScaledVector(scratch.shift, pose.truck);
    }
    camera.lookAt(scratch.look);
  }
}
