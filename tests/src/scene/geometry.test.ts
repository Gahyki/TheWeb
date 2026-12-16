import assert from "node:assert/strict";
import { test } from "node:test";
import { spiralArmGeometry } from "../../../src/scene/geometry.js";

test("a spiral arm is one connected logarithmic spiral, each vertex carrying its polar angle", () => {
  const sweep = Math.PI * 1.3;
  const segments = 96;
  const geometry = spiralArmGeometry(1, 3.2, sweep, segments);
  const position = geometry.getAttribute("position");
  const angle = geometry.getAttribute("aAngle");
  assert.equal(position.count, segments * 2);
  assert.equal(angle.count, segments * 2);
  const radius = (i: number) => Math.hypot(position.getX(i), position.getZ(i));
  const close = (a: number, b: number, label: string) => assert.ok(Math.abs(a - b) < 1e-5, `${label}: ${a} vs ${b}`);

  close(radius(0), 1, "inner radius");
  close(angle.getX(0), 0, "inner angle");
  close(radius(position.count - 1), 3.2, "outer radius");
  close(angle.getX(position.count - 1), -sweep, "outer angle");
  for (let i = 0; i < position.count; i += 1) {
    assert.equal(position.getY(i), 0);
    close(position.getX(i), Math.cos(angle.getX(i)) * radius(i), `x of vertex ${i}`);
    close(position.getZ(i), Math.sin(angle.getX(i)) * radius(i), `z of vertex ${i}`);
  }
  const growth = radius(2) / radius(0);
  assert.ok(growth > 1);
  for (let s = 1; s < segments; s += 1) {
    close(position.getX(s * 2), position.getX(s * 2 - 1), `segment ${s} joins, x`);
    close(position.getZ(s * 2), position.getZ(s * 2 - 1), `segment ${s} joins, z`);
    close(radius(s * 2) / radius(s * 2 - 2), growth, `segment ${s} growth`);
    close(angle.getX(s * 2 - 2) - angle.getX(s * 2), sweep / segments, `segment ${s} turn`);
  }
});
