package com.gahyki.theweb.cli

import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import java.io.ByteArrayOutputStream
import java.io.PrintStream
import java.net.URLDecoder

class TerminalQrTest {
    private val uri = "otpauth://totp/Gahyki:owner%40example.com?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Gahyki&digits=6&period=30"
    private val reset = "\u001b[0m"
    private val dark = "30" to "40"
    private val light = "97" to "107"

    /** The modules a terminal shows (true is dark), two rows per line, checking every cell's colors. */
    private fun readBack(text: String): List<List<Boolean>> {
        val grid = ArrayList<List<Boolean>>()
        for (line in text.split("\n")) {
            assertThat(line).endsWith(reset)
            val cells = line.removeSuffix(reset).split("▀")
            assertThat(cells.last()).isEmpty()
            val modules = cells.dropLast(1).map { cell ->
                assertThat(cell).startsWith("\u001b[").endsWith("m")
                val parts = cell.substring(2, cell.length - 1).split(";")
                assertThat(parts).hasSize(2)
                assertThat(parts[0]).isIn(dark.first, light.first)
                assertThat(parts[1]).isIn(dark.second, light.second)
                (parts[0] == dark.first) to (parts[1] == dark.second)
            }
            grid.add(modules.map { it.first })
            grid.add(modules.map { it.second })
        }
        return grid
    }

    /** The text a QR reader finds in a module grid, each module drawn as 4 by 4 pixels. */
    private fun scan(grid: List<List<Boolean>>): String {
        val scale = 4
        val width = grid[0].size * scale
        val height = grid.size * scale
        val pixels = IntArray(width * height) { index ->
            val x = (index % width) / scale
            val y = (index / width) / scale
            if (grid[y][x]) 0xff000000.toInt() else 0xffffffff.toInt()
        }
        val bitmap = BinaryBitmap(HybridBinarizer(RGBLuminanceSource(width, height, pixels)))
        return QRCodeReader().decode(bitmap, mapOf(DecodeHintType.PURE_BARCODE to true)).text
    }

    @Test
    fun `reads back as the encoder's modules inside a light border of 4`() {
        val modules = TerminalQr.modules(uri)!!
        val grid = readBack(TerminalQr.render(uri)!!)
        val side = modules.size + 2 * TerminalQr.BORDER
        // The last line's lower half is past the code, so light.
        assertThat(grid.size).isEqualTo(side + side % 2)
        for (y in grid.indices) {
            for (x in 0 until side) {
                val inside = x - 4 in modules.indices && y - 4 in modules.indices
                assertThat(grid[y][x]).describedAs("$x,$y").isEqualTo(inside && modules[y - 4][x - 4])
            }
        }
        assertThat(scan(grid)).isEqualTo(uri)
    }

    @Test
    fun `is a block of half blocks, one character per module across, within 80 columns`() {
        val side = TerminalQr.modules(uri)!!.size + 8
        val lines = TerminalQr.render(uri)!!.split("\n").map { it.replace(Regex("\u001b\\[[0-9;]*m"), "") }
        assertThat(lines).hasSize((side + 1) / 2)
        for (line in lines) assertThat(line).isEqualTo("▀".repeat(side))
        assertThat(side).isLessThanOrEqualTo(80)
    }

    @Test
    fun `is drawn only on a terminal`() {
        val out = ByteArrayOutputStream()
        ConsoleTerminal(console = null, out = PrintStream(out, true, Charsets.UTF_8)).showQr(uri)
        assertThat(out.size()).isZero()
        // A URI too long for 80 columns gets no code; the key and URI still print.
        assertThat(TerminalQr.render("otpauth://totp/Gahyki:" + "x".repeat(2000))).isNull()
    }

    @Test
    fun `owner create shows it right after the Add this line, for the key it enrolls, named Gahyki and the email, and the printed lines stay the same`() {
        CliSite().use { site ->
            site.setup().createOwner(OWNER_EMAIL, OWNER_PASSWORD)
            val shown = ArrayList<String>()
            val prompts = object : Typed() {
                // The code comes from the QR's URI, as a phone that scanned it would make it.
                override fun answer(question: String, hidden: Boolean) = codeFor(shown[0], site.clock.millis())

                override fun showQr(uri: String) {
                    shown.add(uri)
                    log.add("QR")
                }
            }
            site.setup(prompts).enrollTotp(OWNER_EMAIL, OWNER_PASSWORD)
            assertThat(shown).hasSize(1)
            val uri = shown[0]
            val key = OwnerSetup.setupKeyOf(uri)
            assertThat(prompts.log.subList(0, 6)).containsExactly(
                "\nIf your authenticator app has an entry from an earlier owner:create or owner:reset on this database, delete it" +
                    " first: only this one works. It is named Gahyki: and your email, or after the site's host if it is from before" +
                    " that naming.",
                "Add this to your authenticator app (setup key, time-based):",
                "QR",
                "  Key: $key",
                "  URI: $uri\n",
                "ask: Enter the 6-digit code from the app: ",
            )
            assertThat(prompts.log.subList(6, 8)).containsExactly(
                "\nTwo-factor sign-in is on, and you were signed out of every session.",
                "Backup codes (each works once; store them offline now, they are not shown again):",
            )
            assertThat(prompts.log).hasSize(8 + 10)
            // Scanned, the terminal's QR names the entry Gahyki: and the owner's email.
            val scanned = scan(readBack(TerminalQr.render(uri)!!))
            assertThat(scanned).isEqualTo(uri)
            val label = URLDecoder.decode(java.net.URI(scanned).rawPath.removePrefix("/"), Charsets.UTF_8)
            assertThat(label).isEqualTo("Gahyki:$OWNER_EMAIL")
            assertThat(scanned).contains("&issuer=Gahyki&")
            // A real setup URI fits an 80-column terminal.
            assertThat(TerminalQr.render(uri)!!.split("\n")[0].replace(Regex("\u001b\\[[0-9;]*m"), "").length).isLessThanOrEqualTo(80)
        }
    }
}
