import jsqr from "jsqr";

// CommonJS, so here the default import is the whole module.
const jsQR = jsqr.default;

/** What a QR reader gets from modules (true is dark) drawn `scale` pixels each, dark on light only: the text, or null. */
export function readQr(grid: boolean[][], scale = 4) {
  const width = grid[0].length * scale;
  const height = grid.length * scale;
  const pixels = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (grid[Math.floor(y / scale)][Math.floor(x / scale)]) {
        pixels.fill(0, (y * width + x) * 4, (y * width + x) * 4 + 3);
      }
    }
  }
  return jsQR(pixels, width, height, { inversionAttempts: "dontInvert" })?.data ?? null;
}

/** What an authenticator app reads from an otpauth:// URI: the entry's label, decoded, and the issuer parameter. */
export function entryOf(totpURI: string) {
  const uri = new URL(totpURI);
  return { label: decodeURIComponent(uri.pathname.slice(1)), issuer: uri.searchParams.get("issuer") };
}
