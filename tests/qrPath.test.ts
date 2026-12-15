import assert from "node:assert/strict";
import { test } from "node:test";
import { createOTP } from "@better-auth/utils/otp";
import { generateRandomString } from "better-auth/crypto";
import { generate } from "lean-qr";
import { totpIssuer } from "../server/registrationContract.js";
import { QR_BORDER, qrDrawing } from "../src/ui/signIn/qrPath.js";
import { readQr } from "./qrRead.js";

const TOTP_URI =
  "otpauth://totp/www.example.com-2026-12-15T0500Z:member%40example.com?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=www.example.com-2026-12-15T0500Z&digits=6&period=30";

type Point = [number, number];

/** The path's closed outlines; it uses only M, L and Z, as lean-qr writes it. */
function outlines(path: string): Point[][] {
  assert.match(path, /^(M\d+ \d+(L\d+ \d+)*Z)+$/);
  return path
    .split("Z")
    .filter(Boolean)
    .map((outline) =>
      outline
        .slice(1)
        .split("L")
        .map((point) => point.split(" ").map(Number) as Point),
    );
}

/** SVG's default nonzero fill: is (x, y) inside? */
function filled(shapes: Point[][], x: number, y: number) {
  let winding = 0;
  for (const shape of shapes) {
    for (let i = 0; i < shape.length; i++) {
      const [x1, y1] = shape[i];
      const [x2, y2] = shape[(i + 1) % shape.length];
      if (y1 <= y !== y2 <= y && x < x1 + ((y - y1) * (x2 - x1)) / (y2 - y1)) {
        winding += y2 > y1 ? 1 : -1;
      }
    }
  }
  return winding !== 0;
}

test("the path fills exactly lean-qr's dark modules, and the border around them stays light", () => {
  for (const text of [TOTP_URI, "x", `${TOTP_URI}&more=${"y".repeat(200)}`]) {
    const code = generate(text);
    const drawing = qrDrawing(text);
    assert.equal(drawing.size, code.size, text);
    const shapes = outlines(drawing.path);
    let dark = 0;
    for (let y = -QR_BORDER; y < code.size + QR_BORDER; y++) {
      for (let x = -QR_BORDER; x < code.size + QR_BORDER; x++) {
        const want = code.get(x, y);
        dark += want ? 1 : 0;
        assert.equal(filled(shapes, x + 0.5, y + 0.5), want, `${text.length} characters, module ${x},${y}`);
      }
    }
    assert.ok(dark > code.size, "a real code");
  }
});

/** The drawing's modules, border included, as the page fills them. */
function drawnModules(text: string) {
  const drawing = qrDrawing(text);
  const shapes = outlines(drawing.path);
  return Array.from({ length: drawing.side }, (_, row) =>
    Array.from({ length: drawing.side }, (_, column) => filled(shapes, column - QR_BORDER + 0.5, row - QR_BORDER + 0.5)),
  );
}

test("a QR reader reads each drawing back as its setup URI, made the way registration makes it", () => {
  const at = new Date("2026-12-15T05:00:00Z");
  const emails = ["member@example.com", `${"a".repeat(64)}@${"b".repeat(60)}.example`, "zoë@exämple.com", "名前@example.jp"];
  for (const email of emails) {
    for (const appName of ["www.example.com", "localhost:5173"]) {
      const uri = createOTP(generateRandomString(32), { digits: 6, period: 30 }).url(totpIssuer(appName, at), email);
      assert.equal(readQr(drawnModules(uri)), uri);
    }
  }
  assert.equal(readQr(drawnModules(TOTP_URI)), TOTP_URI);
});

test("the view box holds the code and a 4-module border on every side", () => {
  const drawing = qrDrawing(TOTP_URI);
  assert.equal(QR_BORDER, 4);
  assert.equal(drawing.side, drawing.size + 8);
  assert.equal(drawing.viewBox, `-4 -4 ${drawing.size + 8} ${drawing.size + 8}`);
});

test("different text draws a different code", () => {
  assert.notEqual(qrDrawing(TOTP_URI).path, qrDrawing(TOTP_URI.replace("JBSW", "KBSW")).path);
});
