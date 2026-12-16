import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { describe, test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { memoryAdapter } from "better-auth/adapters/memory";
import { generate } from "lean-qr";
import { parseAuthConfig } from "../../server/authConfig.js";
import { createAuth } from "../../server/betterAuth.js";
import { showQr, terminalPrompts } from "../../scripts/ownerScript.js";
import { createOwner, enrollTotp } from "../../scripts/ownerSetup.js";
import { renderTerminalQr } from "../../scripts/terminalQr.js";
import { authEnv, emptyMemoryDb, OWNER_EMAIL, OWNER_PASSWORD, totpCode } from "../helpers/authHarness.js";
import { entryOf, readQr } from "../helpers/qrRead.js";

const URI =
  "otpauth://totp/Gahyki:owner%40example.com?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Gahyki&digits=6&period=30";
const RESET = "\x1b[0m";
// Foreground for the top module, background for the bottom one: black or bright white, never the theme's default.
const DARK = { foreground: "30", background: "40" };
const LIGHT = { foreground: "97", background: "107" };

function shade(code: string | undefined, kind: "foreground" | "background") {
  assert.ok(code === DARK[kind] || code === LIGHT[kind], `${kind} ${code}`);
  return code === DARK[kind];
}

/** The modules a terminal shows for `text` (true is dark), two rows per line. */
function readBack(text: string) {
  const grid: boolean[][] = [];
  for (const line of text.split("\n")) {
    assert.ok(line.endsWith(RESET), "each line ends with a reset");
    const cells = line.slice(0, -RESET.length).split("▀");
    assert.equal(cells.pop(), "", "a line ends with a half block, then the reset");
    const modules = cells.map((cell) => {
      // Each half block sets both colors: ESC [ top ; bottom m
      assert.ok(cell.startsWith("\x1b[") && cell.endsWith("m"), JSON.stringify(cell));
      const [top, bottom, ...rest] = cell.slice(2, -1).split(";");
      assert.deepEqual(rest, []);
      return [shade(top, "foreground"), shade(bottom, "background")];
    });
    grid.push(
      modules.map(([top]) => top),
      modules.map(([, bottom]) => bottom),
    );
  }
  return grid;
}

describe("the QR code in the terminal", () => {
  test("reads back as lean-qr's modules inside a light border of 4", () => {
    const code = generate(URI);
    const side = code.size + 8;
    // An odd side leaves the last line's lower half past the border: light too.
    const expected = Array.from({ length: side + (side % 2) }, (_, row) =>
      Array.from({ length: side }, (_, column) => {
        const [x, y] = [column - 4, row - 4];
        return x >= 0 && y >= 0 && x < code.size && y < code.size && code.get(x, y);
      }),
    );
    assert.deepEqual(readBack(renderTerminalQr(URI)), expected);
    assert.equal(readQr(readBack(renderTerminalQr(URI))), URI, "a QR reader reads it back");
    // The finder patterns' corners are dark, so the grid isn't blank.
    assert.ok(code.get(0, 0) && code.get(code.size - 1, 0) && code.get(0, code.size - 1));
  });

  test("is a block of half blocks, one character per module across", () => {
    const side = generate(URI).size + 8;
    const lines = renderTerminalQr(URI).split("\n").map((line) => stripVTControlCharacters(line));
    assert.equal(lines.length, Math.ceil(side / 2));
    for (const line of lines) {
      assert.equal(line, "▀".repeat(side));
    }
  });

  test("is drawn only on a terminal", () => {
    const written: string[] = [];
    const output = (isTTY?: boolean) =>
      Object.assign(
        new Writable({
          write(chunk, _encoding, done) {
            written.push(String(chunk));
            done();
          },
        }),
        { isTTY },
      );
    showQr(URI, output());
    showQr(URI, output(false));
    assert.deepEqual(written, []);
    showQr(URI, output(true));
    assert.deepEqual(written, [`${renderTerminalQr(URI)}\n`]);

    // The owner scripts' prompts draw on stdout, under the same rule. Swapped and put back synchronously, so no test output is caught.
    const { write, isTTY } = process.stdout;
    const printed: string[] = [];
    process.stdout.write = ((chunk: unknown) => printed.push(String(chunk)) > 0) as typeof process.stdout.write;
    try {
      for (const tty of [false, true]) {
        Object.assign(process.stdout, { isTTY: tty });
        terminalPrompts.showQr?.(URI);
      }
    } finally {
      Object.assign(process.stdout, { write, isTTY });
    }
    assert.deepEqual(printed, [`${renderTerminalQr(URI)}\n`]);
  });

  test("owner:create shows it right after the 'Add this' line, for the key it enrolls, named Gahyki: and the email; the printed lines stay the same", async () => {
    const settings = parseAuthConfig(authEnv());
    assert.ok("config" in settings);
    const auth = createAuth(settings.config, memoryAdapter(emptyMemoryDb()), "script");
    await createOwner(auth, OWNER_EMAIL, OWNER_PASSWORD);
    const log: string[] = [];
    const shown: string[] = [];
    await enrollTotp(auth, OWNER_EMAIL, OWNER_PASSWORD, {
      say: (text) => log.push(text),
      // The code comes from the QR's URI, as a phone that scanned it would make it.
      ask: async (question) => {
        log.push(`ask: ${question}`);
        return totpCode(shown[0] ?? "");
      },
      askNewPassword: async () => assert.fail("no new password here"),
      showQr: (uri) => {
        shown.push(uri);
        log.push("QR");
      },
    });
    assert.equal(shown.length, 1);
    const uri = shown[0] ?? "";
    const key = new URL(uri).searchParams.get("secret");
    assert.deepEqual(log.slice(0, 6), [
      "\nIf your authenticator app has an entry from an earlier owner:create or owner:reset on this database, delete it" +
        " first: only this one works. It is named Gahyki: and your email, or after the site's host if it is from before" +
        " that naming.",
      "Add this to your authenticator app (setup key, time-based):",
      "QR",
      `  Key: ${key}`,
      `  URI: ${uri}\n`,
      "ask: Enter the 6-digit code from the app: ",
    ]);
    assert.deepEqual(log.slice(6, 8), [
      "\nTwo-factor sign-in is on, and you were signed out of every session.",
      "Backup codes (each works once; store them offline now, they are not shown again):",
    ]);
    assert.equal(log.length, 8 + 10);
    // Scanned, the terminal's QR names the entry Gahyki: and the owner's email.
    const scanned = readQr(readBack(renderTerminalQr(uri))) ?? "";
    assert.equal(scanned, uri);
    assert.deepEqual(entryOf(scanned), { label: `Gahyki:${OWNER_EMAIL}`, issuer: "Gahyki" });
    // A real setup URI fits an 80-column terminal.
    assert.ok(stripVTControlCharacters(renderTerminalQr(uri).split("\n")[0] ?? "").length <= 80);
  });
});
