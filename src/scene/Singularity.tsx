import { useFrame, useThree } from "@react-three/fiber";
import { useEffect, useMemo, useRef } from "react";
import type { Group } from "three";
import { WebGLRenderTarget } from "three";
import { bloomOn, useSiteStore } from "../state/store";
import { ACCRETION_DISK_RADIUS, PHOTON_RING_RADIUS } from "./config";
import { circleGeometry, spiralArmGeometry } from "./geometry";
import { DETERMINISTIC, diskTurn, singularity } from "./registry";
import { makeLineMaterial, makeTrailMaterial } from "./shaders";

const noRaycast = () => null;

const DISK_RINGS = [
  { radius: 1.35, base: 0.12, glow: 0.55 },
  { radius: 1.9, base: 0.09, glow: 0.42 },
  { radius: 2.65, base: 0.06, glow: 0.3 },
];

const DISK_SPEED = 0.9;
/** Each ring's moon starts this far round from the last. */
const DISK_SPACING = 2.1;

/** The black hole the sun collapses into; mount it last so det-mode shader phases keep their order. */
export function Singularity({ density }: { density: number }) {
  const ringRef = useRef<Group>(null);
  const diskRef = useRef<Group>(null);
  const armsRef = useRef<Group>(null);
  const gl = useThree((state) => state.gl);
  const camera = useThree((state) => state.camera);
  const scene = useThree((state) => state.scene);
  const composed = useSiteStore(bloomOn);

  const assets = useMemo(() => {
    const ringGeometry = circleGeometry(1, Math.round(160 * density));
    const ringMaterial = makeLineMaterial({
      color: "#fff6dc",
      opacity: 0.8,
      breath: 0.05,
      reveal: singularity.horizon,
    });
    const haloMaterial = makeLineMaterial({
      color: "#fff6dc",
      opacity: 0.25,
      breath: 0.05,
      reveal: singularity.horizon,
    });
    const diskGeometry = circleGeometry(1, Math.round(160 * density), true);
    const diskMaterials = DISK_RINGS.map(({ base, glow }, index) => {
      const material = makeTrailMaterial("#fff0c4", singularity.disk);
      material.uniforms.uBase.value = base;
      material.uniforms.uGlow.value = glow;
      material.uniforms.uMoonAngle.value = index * DISK_SPACING;
      return material;
    });
    const armGeometry = spiralArmGeometry(1.0, ACCRETION_DISK_RADIUS, Math.PI * 1.3, Math.round(96 * density));
    const armMaterial = makeTrailMaterial("#fff0c4", singularity.disk);
    armMaterial.uniforms.uBase.value = 0.05;
    armMaterial.uniforms.uGlow.value = 0.4;
    armMaterial.uniforms.uMoonAngle.value = 0.05;
    return {
      ringGeometry,
      ringMaterial,
      haloMaterial,
      diskGeometry,
      diskMaterials,
      armGeometry,
      armMaterial,
    };
  }, [density]);

  useEffect(() => {
    return () => {
      assets.ringGeometry.dispose();
      assets.ringMaterial.dispose();
      assets.haloMaterial.dispose();
      assets.diskGeometry.dispose();
      for (const material of assets.diskMaterials) {
        material.dispose();
      }
      assets.armGeometry.dispose();
      assets.armMaterial.dispose();
    };
  }, [assets]);

  const warmed = useRef<typeof assets | null>(null);
  useEffect(() => {
    let live = true;
    warmed.current = null;
    const build = () => {
      const ring = ringRef.current;
      const disk = diskRef.current;
      if (!live || !ring || !disk) {
        return;
      }
      const target = composed ? new WebGLRenderTarget(1, 1) : null;
      const previous = gl.getRenderTarget();
      gl.setRenderTarget(target);
      const builds = [gl.compileAsync(ring, camera, scene), gl.compileAsync(disk, camera, scene)];
      gl.setRenderTarget(previous);
      target?.dispose();
      void Promise.all(builds).then(() => {
        if (live) {
          warmed.current = assets;
        }
      });
    };
    let frame = 0;
    const afterFirstDraw = () => {
      if (gl.info.render.frame === 0) {
        frame = requestAnimationFrame(afterFirstDraw);
      } else if (typeof requestIdleCallback === "function") {
        requestIdleCallback(build, { timeout: 500 });
      } else {
        setTimeout(build, 0);
      }
    };
    frame = requestAnimationFrame(afterFirstDraw);
    return () => {
      live = false;
      cancelAnimationFrame(frame);
    };
  }, [assets, gl, camera, scene, composed]);

  useFrame((_, delta) => {
    const horizon = singularity.horizon.value;
    const disk = singularity.disk.value;
    const ring = ringRef.current;
    if (ring) {
      ring.visible = horizon > 0.002;
      ring.scale.setScalar(0.15 + 0.85 * Math.min(horizon, 1));
    }
    if (diskRef.current) {
      diskRef.current.visible = disk > 0.002;
    }
    (window as unknown as { __hole?: unknown }).__hole = {
      ring: ring?.visible ?? false,
      disk: diskRef.current?.visible ?? false,
      warm: warmed.current === assets,
    };
    if (disk <= 0.002 || DETERMINISTIC) {
      return;
    }
    diskTurn.value +=
      Math.min(delta, 0.05) * DISK_SPEED * (useSiteStore.getState().reducedMotion ? 0.15 : 1);
    DISK_RINGS.forEach(({ radius }, index) => {
      const angle = assets.diskMaterials[index].uniforms.uMoonAngle;
      angle.value = (index * DISK_SPACING + diskTurn.value * (DISK_RINGS[0].radius / radius) ** 1.5) % (Math.PI * 2);
    });
    if (armsRef.current) {
      armsRef.current.rotation.y = -diskTurn.value * 0.5;
    }
  });

  return (
    <>
      <group ref={ringRef} visible={false}>
        <mesh scale={PHOTON_RING_RADIUS * 0.97} raycast={noRaycast}>
          <sphereGeometry args={[1, 48, 24]} />
          <meshBasicMaterial color="black" />
        </mesh>
        <lineLoop
          geometry={assets.ringGeometry}
          material={assets.ringMaterial}
          scale={PHOTON_RING_RADIUS}
          raycast={noRaycast}
        />
        <lineLoop
          geometry={assets.ringGeometry}
          material={assets.haloMaterial}
          scale={PHOTON_RING_RADIUS * 1.08}
          raycast={noRaycast}
        />
      </group>
      <group ref={diskRef} visible={false}>
        {DISK_RINGS.map(({ radius }, index) => (
          <lineLoop
            key={radius}
            geometry={assets.diskGeometry}
            material={assets.diskMaterials[index]}
            scale={radius}
            raycast={noRaycast}
          />
        ))}
        <group ref={armsRef}>
          <lineSegments geometry={assets.armGeometry} material={assets.armMaterial} raycast={noRaycast} />
          <lineSegments
            geometry={assets.armGeometry}
            material={assets.armMaterial}
            rotation-y={Math.PI}
            raycast={noRaycast}
          />
        </group>
      </group>
    </>
  );
}
