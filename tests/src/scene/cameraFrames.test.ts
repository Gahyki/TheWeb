import assert from "node:assert/strict";
import { test } from "node:test";
import gsap from "gsap";
import { MathUtils, PerspectiveCamera, Vector3 } from "three";
import {
  fitDistance,
  focusElevationOf,
  glide,
  holeComposeDistance,
  holeDistance,
  holeDolly,
  placeCamera,
  settleSide,
} from "../../../src/scene/cameraMath.js";
import { BODY_MAP, OVERVIEW_CAMERA } from "../../../src/scene/config.js";
import { FLIGHT_SECONDS } from "../../../src/scene/infall.js";
import { type BodyId, signInBeside } from "../../../src/state/store.js";

type Viewport = { width: number; height: number; isMobile: boolean; shortLandscape: boolean };
type Pose = { azimuth: number; elevation: number; radius: number; off: number; truck: number; side: number };
type Frame = { pose: Pose; center: Vector3; compose: number };
type Point = { x: number; y: number };
type Shot = { seconds: number; next: (t: number, dt: number) => Frame };

const DESKTOP: Viewport = { width: 1440, height: 900, isMobile: false, shortLandscape: false };
const SIDEWAYS: Viewport = { width: 844, height: 390, isMobile: true, shortLandscape: true };
const UPRIGHT: Viewport = { width: 390, height: 844, isMobile: true, shortLandscape: false };
const VIEWPORTS = [
  ["desktop", DESKTOP],
  ["sideways phone", SIDEWAYS],
  ["upright phone", UPRIGHT],
] as const;

const FRAME = 1 / 60;
const ORIGIN = new Vector3();
const DISK_MARK = new Vector3(1, 0, 0);
const ease = gsap.parseEase("power2.inOut");

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const sideFor = (viewport: Viewport, hole: boolean) =>
  (hole ? signInBeside(viewport) : !viewport.isMobile) ? 1 : 0;
const stackedOn = (viewport: Viewport) => !signInBeside(viewport);
const overviewRadius = (viewport: Viewport) =>
  OVERVIEW_CAMERA.radius * (viewport.width < viewport.height ? 1.55 : 1);
const gap = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

function film(viewport: Viewport, start: Frame, shot: Shot) {
  const camera = new PerspectiveCamera(50, viewport.width / viewport.height, 0.1, 500);
  const scratch = { look: new Vector3(), right: new Vector3(), up: new Vector3(), shift: new Vector3() };
  const toScreen = (point: Vector3): Point => {
    const p = point.clone().project(camera);
    return { x: ((p.x + 1) / 2) * viewport.width, y: ((1 - p.y) / 2) * viewport.height };
  };
  const place = (frame: Frame) => {
    placeCamera(camera, frame.center, frame.pose, frame.compose, scratch);
    camera.updateMatrixWorld();
    return { focus: toScreen(frame.center), hole: toScreen(ORIGIN), mark: toScreen(DISK_MARK) };
  };
  for (let i = 0; i < 30; i += 1) {
    place(start);
  }
  const frames = [{ t: -FRAME, ...place(start) }];
  for (let i = 0; i <= Math.round(shot.seconds / FRAME); i += 1) {
    frames.push({ t: i * FRAME, ...place(shot.next(i * FRAME, FRAME)) });
  }
  return frames;
}

function maxRollDegrees(frames: { hole: Point; mark: Point }[]) {
  const angle = ({ hole, mark }: { hole: Point; mark: Point }) =>
    Math.atan2(mark.y - hole.y, mark.x - hole.x);
  const base = angle(frames[0]);
  const turn = (frame: { hole: Point; mark: Point }) =>
    Math.atan2(Math.sin(angle(frame) - base), Math.cos(angle(frame) - base));
  return Math.max(...frames.map((frame) => Math.abs(MathUtils.radToDeg(turn(frame)))));
}

function restingHole(viewport: Viewport): Frame {
  const stacked = stackedOn(viewport);
  return {
    center: ORIGIN,
    compose: holeComposeDistance(stacked),
    pose: {
      azimuth: OVERVIEW_CAMERA.initialAzimuth,
      elevation: OVERVIEW_CAMERA.elevation,
      radius: holeDistance(stacked),
      off: 1,
      truck: 1,
      side: sideFor(viewport, true),
    },
  };
}

function restingOverview(viewport: Viewport, compose: number): Frame {
  return {
    center: ORIGIN,
    compose,
    pose: {
      azimuth: OVERVIEW_CAMERA.initialAzimuth,
      elevation: OVERVIEW_CAMERA.elevation,
      radius: overviewRadius(viewport),
      off: 0,
      truck: 0,
      side: sideFor(viewport, false),
    },
  };
}

function restingSection(viewport: Viewport, id: BodyId): Frame {
  return {
    center: new Vector3(BODY_MAP[id].orbitRadius, 0, 0),
    compose: BODY_MAP[id].focusDistance,
    pose: {
      azimuth: -0.35,
      elevation: focusElevationOf(id),
      radius: fitDistance(id, viewport.isMobile),
      off: 1,
      truck: 0,
      side: sideFor(viewport, false),
    },
  };
}

function holeDollyShot(viewport: Viewport, reduced: boolean, start: Frame): Shot {
  const stacked = stackedOn(viewport);
  const dolly = holeDolly(reduced, start.pose.off, start.pose.truck);
  const side = sideFor(viewport, true);
  const startSide = start.pose.off < 0.001 ? side : start.pose.side;
  const target = holeComposeDistance(stacked);
  const center = new Vector3();
  let compose = dolly.holdCompose ? start.compose : target;
  let composeFrom: number | null = null;
  return {
    seconds: dolly.at + dolly.seconds + 3,
    next: (t, dt) => {
      const e = ease(clamp01((t - dolly.at) / dolly.seconds));
      if (!dolly.holdCompose) {
        compose = glide(compose, target, dt);
      } else if (t >= dolly.at) {
        composeFrom ??= compose;
        compose = lerp(composeFrom, target, e);
      }
      center.copy(start.center).multiplyScalar(1 - ease(clamp01((t - dolly.at) / (dolly.seconds * 0.85))));
      return {
        center,
        compose,
        pose: {
          azimuth: start.pose.azimuth,
          elevation: lerp(start.pose.elevation, OVERVIEW_CAMERA.elevation, e),
          radius: lerp(start.pose.radius, holeDistance(stacked), e),
          off: lerp(start.pose.off, 1, e),
          truck: lerp(dolly.truck, 1, e),
          side: lerp(startSide, side, e),
        },
      };
    },
  };
}

function closeShot(viewport: Viewport, reduced: boolean): Shot {
  const start = restingHole(viewport);
  const seconds = reduced ? 0.5 : FLIGHT_SECONDS.close;
  return {
    seconds: seconds + 0.2,
    next: (t) => {
      const e = ease(clamp01(t / seconds));
      return {
        ...start,
        pose: {
          ...start.pose,
          radius: lerp(start.pose.radius, overviewRadius(viewport), e),
          off: 1 - e,
          truck: t < seconds ? 1 : 0,
        },
      };
    },
  };
}

function holdStill(frame: Frame): Shot {
  return { seconds: 0.1, next: () => frame };
}

test("opening the black hole from the overview slides the view without rolling it", () => {
  for (const [name, viewport] of VIEWPORTS) {
    const settled = film(viewport, restingHole(viewport), holdStill(restingHole(viewport))).at(-1);
    assert.ok(settled);
    for (const reduced of [false, true]) {
      for (const compose of [0, BODY_MAP.saturn.focusDistance]) {
        const label = `${name}, ${reduced ? "reduced" : "full"} motion, compose ${compose}`;
        const start = restingOverview(viewport, compose);
        const dolly = holeDolly(reduced, start.pose.off, start.pose.truck);
        const frames = film(viewport, start, holeDollyShot(viewport, reduced, start));
        assert.ok(maxRollDegrees(frames) < 1, `${label}: rolled ${maxRollDegrees(frames).toFixed(1)}°`);
        if (signInBeside(viewport)) {
          const rise = Math.max(...frames.map(({ hole }) => Math.abs(hole.y - viewport.height / 2)));
          assert.ok(rise < 1, `${label}: left mid-height by ${rise.toFixed(1)}px`);
        }
        const landing = frames.find(({ t }) => t >= dolly.at + dolly.seconds - FRAME / 2);
        assert.ok(landing, `${label}: no frame at landing`);
        const late = gap(landing.hole, settled.hole);
        assert.ok(late < 0.5, `${label}: slid ${late.toFixed(1)}px after the camera landed`);
        const landed = frames.at(-1);
        assert.ok(landed && gap(landed.hole, settled.hole) < 0.5, `${label}: landed off the /sign-in framing`);
      }
    }
  }
});

test("closing the black hole does not roll the view", () => {
  for (const [name, viewport] of VIEWPORTS) {
    for (const reduced of [false, true]) {
      const frames = film(viewport, restingHole(viewport), closeShot(viewport, reduced));
      const roll = maxRollDegrees(frames);
      assert.ok(roll < 1, `${name}, ${reduced ? "reduced" : "full"} motion: rolled ${roll.toFixed(1)}°`);
    }
  }
});

test("Back from a section into the black hole holds the planet still until the camera moves", () => {
  for (const [name, viewport] of VIEWPORTS) {
    const settled = film(viewport, restingHole(viewport), holdStill(restingHole(viewport))).at(-1);
    assert.ok(settled);
    for (const id of ["earth", "mars", "saturn"] as const) {
      for (const reduced of [false, true]) {
        const label = `${name}, ${id}, ${reduced ? "reduced" : "full"} motion`;
        const start = restingSection(viewport, id);
        const { at } = holeDolly(reduced, start.pose.off, start.pose.truck);
        const frames = film(viewport, start, holeDollyShot(viewport, reduced, start));
        const rest = frames[0].focus;
        const held = Math.max(...frames.filter(({ t }) => t < at).map(({ focus }) => gap(focus, rest)), 0);
        assert.ok(held < 0.5, `${label}: moved ${held.toFixed(1)}px before the camera did`);
        if (sideFor(viewport, false) === sideFor(viewport, true)) {
          const swing = Math.max(...frames.map(({ focus }) => gap(focus, rest)));
          assert.ok(swing < 8, `${label}: the composed point swung ${swing.toFixed(1)}px`);
        }
        const landed = frames.at(-1);
        assert.ok(landed && gap(landed.hole, settled.hole) < 0.5, `${label}: landed off the /sign-in framing`);
      }
    }
  }
});

test("after a turn mid-flight, the hole glides to its new side instead of jumping on landing", () => {
  for (const [from, to] of [
    [UPRIGHT, SIDEWAYS],
    [SIDEWAYS, UPRIGHT],
  ]) {
    const label = `${from.width}x${from.height} to ${to.width}x${to.height}`;
    const stacked = stackedOn(to);
    const landing = restingHole(from);
    const pose = { ...landing.pose };
    let compose = holeComposeDistance(stacked);
    const frames = film(to, { ...landing, compose }, {
      seconds: 5,
      next: (_, dt) => {
        pose.side = settleSide(pose.side, sideFor(to, true), pose.off, dt);
        pose.radius = MathUtils.lerp(pose.radius, holeDistance(stacked), Math.min(1, dt * 1.5));
        compose = glide(compose, holeComposeDistance(stacked), dt);
        return { pose, center: ORIGIN, compose };
      },
    });
    const settled = film(to, restingHole(to), holdStill(restingHole(to))).at(-1);
    const landed = frames.at(-1);
    assert.ok(settled && landed);
    assert.equal(pose.side, sideFor(to, true), label);
    assert.ok(gap(landed.hole, settled.hole) < 0.5, `${label}: did not settle on the new framing`);
    const move = gap(frames[0].hole, landed.hole);
    const step = Math.max(...frames.slice(1).map(({ hole }, i) => gap(hole, frames[i].hole)));
    assert.ok(move > 100, `${label}: moved only ${move.toFixed(1)}px`);
    assert.ok(step < move * 0.1, `${label}: one frame moved ${step.toFixed(1)}px of ${move.toFixed(1)}px`);
  }
});
