import { generate } from "lean-qr";
import { toSvgPath } from "lean-qr/extras/svg";

/** The light border around a QR code, in modules: the 4 the QR standard asks for. */
export const QR_BORDER = 4;

/** A QR code as SVG parts: `path` traces the dark modules; `side` is the code plus its border, in modules. */
export type QrDrawing = { size: number; side: number; viewBox: string; path: string };

export function qrDrawing(text: string): QrDrawing {
  const code = generate(text);
  const side = code.size + 2 * QR_BORDER;
  return { size: code.size, side, viewBox: `${-QR_BORDER} ${-QR_BORDER} ${side} ${side}`, path: toSvgPath(code) };
}
