import assert from "node:assert/strict";
import { test } from "node:test";
import { randomBytes } from "node:crypto";
import { generate } from "lean-qr";
import { TOTP_ISSUER } from "../../../../src/contract/registration.js";
import { QR_BORDER, qrDrawing } from "../../../../src/ui/signIn/qrPath.js";
import { entryOf, readQr } from "../../../helpers/qrRead.js";

const TOTP_URI =
  "otpauth://totp/Gahyki:member%40example.com?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Gahyki&digits=6&period=30";

type Point = [number, number];

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** RFC 4648 base32 without padding. */
function base32(bytes: Uint8Array) {
  const bits = [...bytes].map((byte) => byte.toString(2).padStart(8, "0")).join("");
  return (bits.match(/.{1,5}/g) ?? []).map((chunk) => BASE32[Number.parseInt(chunk.padEnd(5, "0"), 2)]).join("");
}

/** A setup URI as the backend writes it (Totp.uri): a 32-byte secret in base32, the email URL-encoded. */
const totpUri = (email: string, secret: Uint8Array = randomBytes(32)) =>
  `otpauth://totp/${encodeURIComponent(TOTP_ISSUER)}:${encodeURIComponent(email)}?secret=${base32(secret)}&issuer=${TOTP_ISSUER}&digits=6&period=30`;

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

test("a QR reader reads each drawing back as its setup URI, made the way registration makes it, named Gahyki: and the email", () => {
  const emails = [
    "member@example.com",
    "member+tag@example.com",
    `${"a".repeat(64)}@${"b".repeat(60)}.example`,
    "zoë@exämple.com",
    "名前@example.jp",
  ];
  for (const email of emails) {
    const uri = totpUri(email);
    const scanned = readQr(drawnModules(uri)) ?? "";
    assert.equal(scanned, uri);
    assert.deepEqual(entryOf(scanned), { label: `Gahyki:${email}`, issuer: "Gahyki" }, email);
  }
  // The label is URL-encoded: "@" is %40 and "+" is %2B.
  assert.match(totpUri("member+tag@example.com"), /^otpauth:\/\/totp\/Gahyki:member%2Btag%40example\.com\?/);
  assert.equal(base32(new TextEncoder().encode("q7Wm-2_xZkP0aL9sD3fG5hJ8kL1zX4cV")), "OE3VO3JNGJPXQWTLKAYGCTBZONCDGZSHGVUEUODLJQYXUWBUMNLA");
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
