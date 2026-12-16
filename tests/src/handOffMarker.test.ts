import assert from "node:assert/strict";
import { test } from "node:test";
import { MARKER, readMarker, type SceneState, writeMarker } from "../../src/handOffMarker.js";

const scene: SceneState = { seed: 772465001, t: 171.29491, speed: 1, time: 3.7499, disk: 1.99494, azimuth: -0.81635, compose: 9.49932 };

test("a scene round-trips through the marker, to five decimals and with a negative azimuth", () => {
  const marker = writeMarker({ ...scene, t: 171.294914, azimuth: -0.816346 });
  assert.equal(marker, `${MARKER}772465001,171.29491,1,3.7499,1.99494,-0.81635,9.49932`);
  assert.deepEqual(readMarker(marker), scene);
  assert.deepEqual(readMarker(writeMarker({ ...scene, seed: 1, speed: 0, time: 0 })), { ...scene, seed: 1, speed: 0, time: 0 });
  assert.deepEqual(readMarker(writeMarker({ ...scene, seed: 2 ** 31 - 2 })), { ...scene, seed: 2 ** 31 - 2 });
});

test("anything this site never writes is no marker", () => {
  const fields = (values: Partial<Record<keyof SceneState, string>>) =>
    MARKER + Object.values({ ...{ seed: "1", t: "2", speed: "1", time: "3", disk: "4", azimuth: "5", compose: "6" }, ...values }).join(",");
  assert.ok(readMarker(fields({})), "the base case reads");
  for (const hash of [
    "",
    "#",
    MARKER,
    `${MARKER}1,2,1,3,4,5`,
    `${MARKER}1,2,1,3,4,5,6,7`,
    `${MARKER}1,2,1,3,4,5,6&invite=${"a".repeat(32)}`,
    `#invite=x&arrived=1,2,1,3,4,5,6`,
    `#ARRIVED=1,2,1,3,4,5,6`,
    fields({ t: "NaN" }),
    fields({ t: "Infinity" }),
    fields({ azimuth: "-Infinity" }),
    fields({ t: "" }),
    fields({ t: " 2" }),
    fields({ t: "1e3" }),
    fields({ t: "0x10" }),
    fields({ t: "+2" }),
    fields({ t: "2." }),
    fields({ t: "-2" }),
    fields({ t: "10000000" }),
    fields({ azimuth: "-10000000" }),
    fields({ compose: "-1" }),
    fields({ seed: "0" }),
    fields({ seed: "1.5" }),
    fields({ seed: String(2 ** 31 - 1) }),
    fields({ seed: "-1" }),
    fields({ speed: "1.00001" }),
    fields({ speed: "-0.1" }),
  ]) {
    assert.equal(readMarker(hash), null, hash);
  }
});
