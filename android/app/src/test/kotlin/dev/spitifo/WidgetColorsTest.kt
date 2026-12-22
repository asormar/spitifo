package dev.spitifo

import dev.spitifo.WidgetColors.Source
import kotlin.math.abs
import kotlin.math.min
import kotlin.random.Random
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class WidgetColorsTest {

    private fun rgb(r: Int, g: Int, b: Int) = (0xFF shl 24) or (r shl 16) or (g shl 8) or b
    private fun flat(color: Int) = IntArray(32 * 32) { color }

    /** Every pairing the widget uses, in both modes, loud and quiet. */
    private fun assertReadable(what: String, source: Source) {
        for (dark in listOf(false, true)) for (quiet in listOf(false, true)) {
            val p = WidgetColors.palette(source, dark, quiet)
            val worst = min(WidgetColors.contrast(p.ink, p.field), WidgetColors.contrast(p.ink, p.ring))
            assertTrue("$what dark=$dark quiet=$quiet: $worst", worst >= WidgetColors.MIN_CONTRAST)
        }
    }

    @Test
    fun plainCoversAlwaysRead() {
        val covers = mapOf(
            "white" to rgb(255, 255, 255), "black" to rgb(0, 0, 0), "grey" to rgb(128, 128, 128),
            "light grey" to rgb(200, 200, 198), "dark grey" to rgb(40, 40, 42),
            "red" to rgb(232, 25, 12), "yellow" to rgb(255, 197, 31), "lime" to rgb(0, 255, 0),
            "blue" to rgb(0, 0, 255), "cyan" to rgb(0, 255, 255), "magenta" to rgb(255, 0, 255),
            "navy" to rgb(10, 16, 48), "cream" to rgb(251, 238, 221), "brown" to rgb(90, 55, 30),
        )
        for ((name, color) in covers) assertReadable(name, WidgetColors.extract(flat(color)))
    }

    @Test
    fun everyHueLightnessAndStrengthReads() {
        for (h in 0 until 360 step 5) for (l in 0..10) for (c in 0..6) {
            assertReadable("l=$l c=$c h=$h", Source(l / 10.0, c * 0.06, h.toDouble()))
        }
    }

    @Test
    fun noisyCoversRead() {
        val random = Random(7)
        repeat(300) { n ->
            val colors = IntArray(1 + n % 6) { rgb(random.nextInt(256), random.nextInt(256), random.nextInt(256)) }
            assertReadable("cover $n", WidgetColors.extract(IntArray(1024) { colors[random.nextInt(colors.size)] }))
        }
    }

    @Test
    fun songsWithoutCoverReadAndKeepTheirColour() {
        for (n in 0 until 400) {
            assertReadable("song $n", WidgetColors.fromTitle("Tema $n", "Artista"))
            assertEquals(3, WidgetColors.bands("Tema $n", "Artista").size)
        }
        assertEquals(WidgetColors.fromTitle("Fuego lento", "x"), WidgetColors.fromTitle("Fuego lento", "x"))
        assertNotEquals(WidgetColors.fromTitle("Fuego lento", "x"), WidgetColors.fromTitle("Marea baja", "x"))
    }

    @Test
    fun almostNoColourGivesGrey() {
        for (v in listOf(0, 60, 128, 200, 255)) {
            assertEquals(0.008, WidgetColors.extract(flat(rgb(v, v, v))).c, 0.0)
        }
        // A handful of red pixels on a grey cover is not its colour.
        val speck = flat(rgb(120, 120, 120)).also { for (i in 0 until 8) it[i] = rgb(255, 0, 0) }
        assertEquals(0.008, WidgetColors.extract(speck).c, 0.0)
        assertEquals(WidgetColors.NEUTRAL, WidgetColors.extract(IntArray(0)))
    }

    @Test
    fun theHueWithMostWeightWins() {
        // Three quarters of dull blue against a quarter of loud orange.
        val orange = WidgetColors.extract(flat(rgb(255, 122, 0)))
        val mix = IntArray(1024) { if (it % 4 == 0) rgb(255, 122, 0) else rgb(96, 104, 128) }
        assertTrue(abs(WidgetColors.extract(mix).h - orange.h) < 3)
        // Black and white around it do not count.
        val framed = IntArray(1024) { if (it % 3 == 0) rgb(255, 122, 0) else if (it % 3 == 1) 0 else rgb(255, 255, 255) }
        assertTrue(abs(WidgetColors.extract(framed).h - orange.h) < 3)
    }

    @Test
    fun quietIsLessColourful() {
        fun spread(c: Int) = listOf(c shr 16 and 255, c shr 8 and 255, c and 255).let { it.max() - it.min() }
        val red = WidgetColors.extract(flat(rgb(232, 25, 12)))
        for (dark in listOf(false, true)) {
            val loud = WidgetColors.palette(red, dark, quiet = false).field
            val quiet = WidgetColors.palette(red, dark, quiet = true).field
            assertTrue(spread(quiet) < spread(loud))
        }
    }
}
