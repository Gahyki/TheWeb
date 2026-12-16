// The fragment a page change to the other host ends in. No imports: the tests read this alone.

const FIELDS = ["seed", "t", "speed", "time", "disk", "azimuth", "compose"] as const;

/** What another page needs to draw on from this one's scene: the seed, the clocks and the camera's angle and framing. */
export type SceneState = Record<(typeof FIELDS)[number], number>;

/** Opens the fragment: the page it leads to is where the other host's transition ended. Never carries anything else. */
export const MARKER = "#arrived=";

/** How writeMarker writes each number. */
const NUMBER = /^-?\d+(?:\.\d+)?$/;

export const writeMarker = (state: SceneState) =>
  MARKER + FIELDS.map((field) => Number(state[field].toFixed(5))).join(",");

/** The scene a marker carries, or null for no marker or one this site never writes. */
export function readMarker(hash: string): SceneState | null {
  if (!hash.startsWith(MARKER)) {
    return null;
  }
  const parts = hash.slice(MARKER.length).split(",");
  if (parts.length !== FIELDS.length || !parts.every((part) => NUMBER.test(part))) {
    return null;
  }
  const [seed, t, speed, time, disk, azimuth, compose] = parts.map(Number);
  const sane = [t, time, disk, Math.abs(azimuth), compose].every((value) => value >= 0 && value < 1e7);
  const valid = Number.isInteger(seed) && seed > 0 && seed < 2 ** 31 - 1 && speed >= 0 && speed <= 1 && sane;
  return valid ? { seed, t, speed, time, disk, azimuth, compose } : null;
}
