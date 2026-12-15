import { generate } from "lean-qr";

const BORDER = 4;
const FOREGROUND = { dark: 30, light: 97 };
const BACKGROUND = { dark: 40, light: 107 };

/**
 * `text` as a QR code for a terminal: each character is two modules, the top
 * one as "▀" in the foreground and the bottom one as the background. The colors
 * are explicit black and white, so it scans on dark and light themes alike.
 */
export function renderTerminalQr(text: string) {
  const code = generate(text);
  const shade = (x: number, y: number) => (code.get(x, y) ? "dark" : "light");
  const lines: string[] = [];
  for (let y = -BORDER; y < code.size + BORDER; y += 2) {
    let line = "";
    for (let x = -BORDER; x < code.size + BORDER; x += 1) {
      // Past the code, get() is false, so the last line's lower half is light.
      line += `\x1b[${FOREGROUND[shade(x, y)]};${BACKGROUND[shade(x, y + 1)]}m▀`;
    }
    lines.push(`${line}\x1b[0m`);
  }
  return lines.join("\n");
}
