import type { BodyId } from "../../state/store.js";

/** Each body's `color` from scene/config.ts, as a literal class Tailwind can see. */
export const TINT: Record<BodyId, string> = {
  sun: "[--tint:#fff0c4]",
  earth: "[--tint:#a8d8ff]",
  mars: "[--tint:#ffc0a0]",
  jupiter: "[--tint:#f4d2a8]",
  saturn: "[--tint:#f3ddab]",
};
