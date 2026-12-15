import { useMemo } from "react";
import { QR_BORDER, qrDrawing } from "./qrPath";

/** Screen pixels per module, so modules are whole pixels wherever the code fits. */
const SCALE = 4;

/** A QR code drawn in the page: black on white with its border, under any colour scheme. No network, no data URL. */
export function QrCode({ text, label }: { text: string; label: string }) {
  const { side, viewBox, path } = useMemo(() => qrDrawing(text), [text]);
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={viewBox}
      width={side * SCALE}
      height={side * SCALE}
      shapeRendering="crispEdges"
      className="h-auto max-w-full forced-color-adjust-none"
    >
      <rect x={-QR_BORDER} y={-QR_BORDER} width={side} height={side} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}
