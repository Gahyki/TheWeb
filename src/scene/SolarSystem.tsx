import { Bloom, EffectComposer } from "@react-three/postprocessing";
import { useFrame } from "@react-three/fiber";
import { useEffect, useMemo, useRef } from "react";
import type { LineLoop } from "three";
import { MathUtils } from "three";
import { openedFromHandOff } from "../crossHost";
import { bloomOn, useSiteStore } from "../state/store";
import { Body, BYSTANDER_DIM, DIM_EASE_RATE, dims } from "./Body";
import { BODIES, SIM_RAMP_RATE } from "./config";
import { circleGeometry } from "./geometry";
import { DETERMINISTIC, infallNow, sim, uTime } from "./registry";
import { makeLineMaterial } from "./shaders";
import { CameraDirector } from "./CameraDirector";
import { PlanetCaption } from "./PlanetCaption";
import { Singularity } from "./Singularity";
import { Stars } from "./Stars";
import { SunGate } from "./SunGate";

const noRaycast = () => null;

function OrbitPaths({ density }: { density: number }) {
  /** Shared brightness: full in the overview, receding like the
   * background planets while a section is focused. */
  const boost = useRef({ value: 1 }).current;
  /** As Body's: a page opened from the other host's starts at this dim. */
  const settled = useRef(openedFromHandOff());
  const lines = useRef<(LineLoop | null)[]>([]);
  const orbits = useMemo(() => {
    return BODIES.filter((def) => def.orbitRadius > 0).map((def) => {
      const gain = { value: 1 };
      return {
        def,
        gain,
        geometry: circleGeometry(def.orbitRadius, Math.round(220 * density)),
        material: makeLineMaterial({ color: "#cfeaff", opacity: 0.7, breath: 0.14, boost: gain }),
      };
    });
  }, [density]);

  useFrame((_, delta) => {
    const target = useSiteStore.getState().view === "overview" ? 1 : BYSTANDER_DIM;
    boost.value = MathUtils.lerp(boost.value, target, settled.current ? 1 : Math.min(1, delta * DIM_EASE_RATE));
    settled.current = false;
    dims.orbits = boost.value;
    orbits.forEach((orbit, index) => {
      const { radius, opacity } = infallNow(orbit.def);
      orbit.gain.value = boost.value * opacity;
      const line = lines.current[index];
      if (line) {
        line.scale.setScalar(radius / orbit.def.orbitRadius);
        line.visible = opacity > 0;
      }
    });
  });

  useEffect(() => {
    return () => {
      for (const orbit of orbits) {
        orbit.geometry.dispose();
        orbit.material.dispose();
      }
    };
  }, [orbits]);

  return (
    <>
      {orbits.map((orbit, index) => (
        <lineLoop
          key={orbit.def.id}
          ref={(line) => {
            lines.current[index] = line;
          }}
          geometry={orbit.geometry}
          material={orbit.material}
          raycast={noRaycast}
        />
      ))}
    </>
  );
}

export function SolarSystem() {
  const isMobile = useSiteStore((state) => state.isMobile);
  const reducedMotion = useSiteStore((state) => state.reducedMotion);
  const bloom = useSiteStore(bloomOn);
  const density = isMobile ? 0.6 : 1;

  // Runs after its children's default-priority frame callbacks (children
  // subscribe first), before the render: positions read last frame's sim.t;
  // shaders get this frame's uTime.
  useFrame((_, delta) => {
    // Settled on a section, orbital motion winds down: the camera rides
    // the focused planet, so every bit of orbit rotates the whole sky
    // behind it — depth turns that into conspicuous background drift the
    // moment the label gives the eye a fixed anchor. The overview and
    // transitions keep full speed.
    // Near-standstill, and settled fast (τ≈140ms): the wind-down must be
    // DONE before the label's 0.45s fade-in, or its rate change is itself
    // the visible background motion at label time.
    const { view, moving } = useSiteStore.getState();
    const targetSpeed = reducedMotion ? 0.05 : view !== "overview" && !moving ? 0.03 : 1;
    sim.speed += (targetSpeed - sim.speed) * Math.min(1, Math.min(delta, 0.05) * SIM_RAMP_RATE);

    const clamped = Math.min(delta, 0.05);
    // Both clocks freeze in deterministic mode: orbital positions and
    // breathing/twinkle phases must not depend on how many frames a run
    // happened to render before the screenshot.
    if (!DETERMINISTIC) {
      sim.t += clamped * sim.speed;
      uTime.value += clamped;
    }
  });

  return (
    <>
      {/* First, so the bodies' focus dim reads the camera this frame places. */}
      <CameraDirector />
      <Stars count={isMobile ? 1400 : 3200} />
      <OrbitPaths density={density} />
      {BODIES.map((def) => (
        <Body key={def.id} def={def} density={density} />
      ))}
      <PlanetCaption />
      <SunGate />
      {bloom && (
        // 4×MSAA (default 8) halves the multisample buffer bandwidth.
        <EffectComposer multisampling={4}>
          <Bloom mipmapBlur intensity={0.55} luminanceThreshold={0.18} luminanceSmoothing={0.35} />
        </EffectComposer>
      )}
      <Singularity density={density} />
    </>
  );
}
