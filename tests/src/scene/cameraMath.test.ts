import assert from "node:assert/strict";
import { test } from "node:test";
import {
  fitDistance,
  focusElevationOf,
  glide,
  holeComposeDistance,
  holeDistance,
  holeDolly,
  landingAzimuth,
  MIN_SUN_HIT_PX,
  outwardAzimuth,
  projectedRadiusPx,
  settleSide,
  shortestDelta,
  simAdvanceDuring,
  sunHitRadiusPx,
} from "../../../src/scene/cameraMath.js";
import { BODY_MAP, BODY_ORDER, FOCUS_ELEVATION, SIM_RAMP_RATE } from "../../../src/scene/config.js";

const TAU = Math.PI * 2;

/** How far the camera sits off the planet's own bearing, in radians. */
const bearingOffset = (id: (typeof BODY_ORDER)[number], isMobile: boolean) => {
  const def = BODY_MAP[id];
  return def.phase - outwardAzimuth(id, 0, isMobile);
};

test("shortestDelta takes the short way round, within (-PI, PI]", () => {
  for (let from = -10; from <= 10; from += 0.7) {
    for (let to = -10; to <= 10; to += 0.9) {
      const delta = shortestDelta(from, to);
      assert.ok(delta > -Math.PI && delta <= Math.PI);
      const turns = (from + delta - to) / TAU;
      assert.ok(Math.abs(turns - Math.round(turns)) < 1e-9);
    }
  }
  assert.equal(shortestDelta(0, Math.PI), Math.PI);
  assert.equal(shortestDelta(0, -Math.PI), Math.PI);
});

test("desktops frame at the configured distance, phones 2.1x farther out", () => {
  for (const id of BODY_ORDER) {
    assert.equal(fitDistance(id, false), BODY_MAP[id].focusDistance);
    assert.equal(fitDistance(id, true), BODY_MAP[id].focusDistance * 2.1);
  }
});

test("a body's own focus elevation overrides the default", () => {
  for (const id of BODY_ORDER) {
    assert.equal(focusElevationOf(id), BODY_MAP[id].focusElevation ?? FOCUS_ELEVATION);
  }
  assert.notEqual(focusElevationOf("sun"), FOCUS_ELEVATION);
});

test("the sun sits at the same screen offset behind every planet", () => {
  for (const isMobile of [false, true]) {
    const screenOffset = (id: (typeof BODY_ORDER)[number]) => {
      const radius = BODY_MAP[id].orbitRadius;
      return bearingOffset(id, isMobile) * (radius / (radius + fitDistance(id, isMobile)));
    };
    assert.ok(Math.abs(bearingOffset("earth", isMobile) - 0.35) < 1e-12);
    for (const id of BODY_ORDER) {
      if (BODY_MAP[id].orbitRadius > 0) {
        assert.ok(Math.abs(screenOffset(id) - screenOffset("earth")) < 1e-12, id);
      }
    }
  }
  assert.equal(bearingOffset("sun", false), 0.35);
});

test("the outward azimuth follows the planet along its orbit", () => {
  for (const id of BODY_ORDER) {
    const turned = outwardAzimuth(id, 30, false) - outwardAzimuth(id, 10, false);
    assert.ok(Math.abs(turned - 20 * BODY_MAP[id].orbitSpeed) < 1e-9, id);
  }
});

test("simAdvanceDuring matches the sim clock's speed ramp", () => {
  // Integrate the ramp SolarSystem applies: speed eases toward 1 at
  // SIM_RAMP_RATE while sim time accumulates.
  const integrate = (duration: number, startSpeed: number) => {
    const steps = 200_000;
    const dt = duration / steps;
    let speed = startSpeed;
    let advanced = 0;
    for (let i = 0; i < steps; i += 1) {
      const next = speed + (1 - speed) * dt * SIM_RAMP_RATE;
      advanced += ((speed + next) / 2) * dt;
      speed = next;
    }
    return advanced;
  };
  for (const duration of [0.5, 1.6, 2.9]) {
    assert.equal(simAdvanceDuring(duration, 1), duration);
    for (const startSpeed of [0, 0.03, 0.5]) {
      assert.ok(Math.abs(simAdvanceDuring(duration, startSpeed) - integrate(duration, startSpeed)) < 1e-4);
    }
  }
});

test("landingAzimuth aims where the planet will be when the flight lands", () => {
  const sim = { t: 42, speed: 0.03 };
  for (const isMobile of [false, true]) {
    for (const id of BODY_ORDER) {
      assert.equal(
        landingAzimuth(id, 2.9, sim, isMobile),
        outwardAzimuth(id, sim.t + simAdvanceDuring(2.9, sim.speed), isMobile),
      );
    }
  }
  assert.notEqual(landingAzimuth("saturn", 2.9, sim, true), landingAzimuth("saturn", 2.9, sim, false));
});

test("projectedRadiusPx matches the sphere's tangent cone", () => {
  const fov = 50;
  const distance = 70;
  const radius = distance * Math.sin((fov * Math.PI) / 360);
  assert.ok(Math.abs(projectedRadiusPx(radius, distance, fov, 720) - 360) < 1e-9);
  const near = projectedRadiusPx(2.3, 35, fov, 720);
  const far = projectedRadiusPx(2.3, 70, fov, 720);
  assert.ok(Math.abs(far / near - 0.5) < 0.01);
  assert.equal(projectedRadiusPx(2.3, 2, fov, 720), Number.POSITIVE_INFINITY);
});

test("the sun's hit target is never under 44px, even on phones", () => {
  const sun = BODY_MAP.sun.radius;
  const desktop = projectedRadiusPx(sun, 70, 50, 720);
  const portrait = projectedRadiusPx(sun, 70 * 1.55, 50, 844);
  const landscape = projectedRadiusPx(sun, 70, 50, 390);
  assert.ok(desktop > 24 && desktop < 27, `desktop ${desktop}`);
  assert.ok(portrait < MIN_SUN_HIT_PX && landscape < MIN_SUN_HIT_PX, `phones ${portrait}, ${landscape}`);
  for (const radius of [desktop, portrait, landscape]) {
    assert.ok(sunHitRadiusPx(radius) >= MIN_SUN_HIT_PX);
    assert.ok(sunHitRadiusPx(radius) > radius);
  }
  assert.equal(MIN_SUN_HIT_PX * 2, 44);
  assert.equal(sunHitRadiusPx(1), MIN_SUN_HIT_PX);
  assert.equal(sunHitRadiusPx(40), 50);
});

test("the black hole composes where a focused planet would", () => {
  for (const stacked of [false, true]) {
    const ratio = holeDistance(stacked) / holeComposeDistance(stacked);
    assert.ok(Math.abs(ratio - fitDistance("sun", stacked) / BODY_MAP.sun.focusDistance) < 1e-12);
  }
  assert.ok(holeDistance(true) > holeDistance(false));
});

test("glide eases out at the same pace at any frame rate, and a stall reads as a pause", () => {
  for (const fps of [30, 60, 144]) {
    let value = 0;
    for (let i = 0; i < fps; i += 1) {
      value = glide(value, 1, 1 / fps);
    }
    assert.ok(Math.abs(value - (1 - Math.exp(-4))) < 1e-9, `${fps}fps`);
  }
  assert.equal(glide(0, 1, 1), glide(0, 1, 0.05));
  assert.equal(glide(2, 2, 0.016), 2);
});

test("the offset side glides to a new target while an offset shows, and snaps while none does", () => {
  assert.equal(settleSide(0, 1, 0, 1 / 60), 1);
  assert.equal(settleSide(1, 0, 0.0005, 1 / 60), 0);
  for (const [from, to] of [
    [0, 1],
    [1, 0],
  ]) {
    let side = from;
    let frames = 0;
    while (side !== to) {
      const next = settleSide(side, to, 1, 1 / 60);
      assert.ok(Math.abs(next - side) <= 1 - Math.exp(-4 / 60) + 1e-12, `frame ${frames} moved too far`);
      assert.ok(Math.abs(to - next) < Math.abs(to - side), `frame ${frames} did not close in`);
      side = next;
      frames += 1;
    }
    assert.ok(frames > 30 && frames < 120, `${frames} frames`);
  }
  assert.equal(settleSide(0, 1, 1, 1), settleSide(0, 1, 1, 0.05));
});

test("the black-hole dolly slides from rest and holds a composed frame until the camera moves", () => {
  assert.deepEqual(holeDolly(false, 0, 0), { at: 0.7, seconds: 2, truck: 1, holdCompose: false });
  assert.deepEqual(holeDolly(true, 0, 0), { at: 0, seconds: 0.5, truck: 1, holdCompose: false });
  assert.deepEqual(holeDolly(false, 1, 0), { at: 0.7, seconds: 2, truck: 0, holdCompose: true });
  assert.deepEqual(holeDolly(true, 0.5, 1), { at: 0, seconds: 0.5, truck: 1, holdCompose: true });
});
