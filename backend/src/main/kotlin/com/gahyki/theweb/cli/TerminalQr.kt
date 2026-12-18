package com.gahyki.theweb.cli

import com.google.zxing.WriterException
import com.google.zxing.qrcode.decoder.ErrorCorrectionLevel
import com.google.zxing.qrcode.encoder.Encoder

/**
 * Text as a QR code for a terminal: each character is two modules, the top one as "▀" in the
 * foreground and the bottom one as the background. The colors are explicit black and white, so it
 * scans on dark and light themes alike.
 */
object TerminalQr {
    const val BORDER = 4
    const val MAX_COLUMNS = 80
    private const val DARK_FOREGROUND = 30
    private const val LIGHT_FOREGROUND = 97
    private const val DARK_BACKGROUND = 40
    private const val LIGHT_BACKGROUND = 107

    /** The modules of `text`'s code, true for dark, at the lowest level of correction that fits 80 columns. */
    fun modules(text: String): Array<BooleanArray>? {
        for (level in listOf(ErrorCorrectionLevel.M, ErrorCorrectionLevel.L)) {
            val matrix = try {
                Encoder.encode(text, level).matrix
            } catch (_: WriterException) {
                return null
            }
            if (matrix.width + 2 * BORDER <= MAX_COLUMNS) {
                return Array(matrix.height) { y -> BooleanArray(matrix.width) { x -> matrix.get(x, y).toInt() == 1 } }
            }
        }
        return null
    }

    /** The code drawn for a terminal, or null when it can't fit 80 columns. */
    fun render(text: String): String? {
        val code = modules(text) ?: return null
        val size = code.size
        fun dark(x: Int, y: Int) = x in 0 until size && y in 0 until size && code[y][x]
        val lines = ArrayList<String>()
        var y = -BORDER
        while (y < size + BORDER) {
            val line = StringBuilder()
            for (x in -BORDER until size + BORDER) {
                val foreground = if (dark(x, y)) DARK_FOREGROUND else LIGHT_FOREGROUND
                val background = if (dark(x, y + 1)) DARK_BACKGROUND else LIGHT_BACKGROUND
                line.append("\u001b[").append(foreground).append(';').append(background).append("m▀")
            }
            lines.add(line.append("\u001b[0m").toString())
            y += 2
        }
        return lines.joinToString("\n")
    }
}
