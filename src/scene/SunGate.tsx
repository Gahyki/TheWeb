import { useFrame, useThree } from "@react-three/fiber";
import { useEffect, useRef } from "react";
import { PerspectiveCamera, Vector3 } from "three";
import { hostRole } from "../hosts";
import { ROUTE_PATHS } from "../router";
import { sunArmed, useSiteStore } from "../state/store";
import { projectedRadiusPx, sunHitRadiusPx } from "./cameraMath";
import { BODY_MAP } from "./config";
import { computeBodyPosition, singularity, singularityAtRest } from "./registry";

const CLICK_SLOP_PX = 10;

type Point = { x: number; y: number };

const projected = new Vector3();
const earth = new Vector3();

/** Hit-tests clicks and taps on the sun by projecting its center: no raycasting, no hit mesh. */
export function SunGate() {
  const gl = useThree((state) => state.gl);
  const get = useThree((state) => state.get);
  const circle = useRef({ x: 0, y: 0, hitR: 0, onScreen: false });
  const pointer = useRef<Point | null>(null);
  const pointing = useRef(false);

  useEffect(() => {
    const canvas = gl.domElement;
    let press: (Point & { id: number }) | null = null;
    const local = (event: PointerEvent): Point => {
      const { left, top } = get().size;
      return { x: event.clientX - left, y: event.clientY - top };
    };
    const onDown = (event: PointerEvent) => {
      press = event.isPrimary && event.button === 0 ? { id: event.pointerId, ...local(event) } : null;
    };
    const onUp = (event: PointerEvent) => {
      const start = press;
      press = null;
      if (!start || start.id !== event.pointerId) {
        return;
      }
      const at = local(event);
      const sun = circle.current;
      if (
        sun.onScreen &&
        Math.hypot(at.x - start.x, at.y - start.y) <= CLICK_SLOP_PX &&
        Math.hypot(at.x - sun.x, at.y - sun.y) <= sun.hitR
      ) {
        const state = useSiteStore.getState();
        const host = hostRole(window.location);
        if (host.role !== "site") {
          state.openBlackHole("sun");
        } else if (sunArmed(state)) {
          // Sign-in is on the app host, whose /void plays the collapse itself.
          window.location.assign(`${host.app}${ROUTE_PATHS.blackHole}`);
        }
      }
    };
    const onCancel = () => {
      press = null;
    };
    const onMove = (event: PointerEvent) => {
      pointer.current = event.pointerType === "mouse" ? local(event) : null;
    };
    const onLeave = () => {
      pointer.current = null;
    };
    canvas.addEventListener("pointerdown", onDown);
    canvas.addEventListener("pointerup", onUp);
    canvas.addEventListener("pointercancel", onCancel);
    canvas.addEventListener("pointermove", onMove);
    canvas.addEventListener("pointerleave", onLeave);
    return () => {
      canvas.removeEventListener("pointerdown", onDown);
      canvas.removeEventListener("pointerup", onUp);
      canvas.removeEventListener("pointercancel", onCancel);
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerleave", onLeave);
      canvas.classList.remove("cursor-pointer");
      pointing.current = false;
    };
  }, [gl, get]);

  useFrame(({ camera, size }) => {
    camera.updateMatrixWorld();
    projected.set(0, 0, 0).project(camera);
    const fov = camera instanceof PerspectiveCamera ? camera.fov : 50;
    const r = projectedRadiusPx(BODY_MAP.sun.radius, camera.position.length(), fov, size.height);
    const sun = circle.current;
    sun.x = ((projected.x + 1) / 2) * size.width;
    sun.y = ((1 - projected.y) / 2) * size.height;
    sun.hitR = sunHitRadiusPx(r);
    sun.onScreen = Math.abs(projected.z) < 1;

    const state = useSiteStore.getState();
    const armed = sunArmed(state);
    const hovered = pointer.current;
    const next = Boolean(
      armed && sun.onScreen && hovered && Math.hypot(hovered.x - sun.x, hovered.y - sun.y) <= sun.hitR,
    );
    if (next !== pointing.current) {
      pointing.current = next;
      gl.domElement.classList.toggle("cursor-pointer", next);
    }

    computeBodyPosition("earth", earth).project(camera);
    (window as unknown as { __sun?: unknown }).__sun = {
      x: sun.x + size.left,
      y: sun.y + size.top,
      r,
      hitR: sun.hitR,
      armed,
      phase: state.blackHole !== "off" ? state.blackHole : singularityAtRest() ? "idle" : "restoring",
      progress: singularity.collapse.value,
      infall: singularity.infall.value,
      earth: {
        x: ((earth.x + 1) / 2) * size.width + size.left,
        y: ((1 - earth.y) / 2) * size.height + size.top,
      },
    };
  });

  return null;
}
