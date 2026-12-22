package dev.spitifo

import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.atan2
import kotlin.math.cbrt
import kotlin.math.cos
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.roundToInt
import kotlin.math.sin

/**
 * The colour of the widgets, taken from the cover. Free of Android, so the
 * contrast rule runs as a plain JVM test.
 *
 * The cover gives the hue and how strong it is; the lightness is always ours
 * (light with dark ink in light mode, dark with light ink in dark mode), and
 * it moves until the ink reads at [MIN_CONTRAST] or more. All in OKLCH, where
 * a lightness step looks the same in every hue. Colours are ARGB ints.
 */
object WidgetColors {

    const val MIN_CONTRAST = 5.5

    /** The cover is reduced to SAMPLE×SAMPLE pixels before looking at it. */
    const val SAMPLE = 32
    private const val BOXES = 24

    /** Lightness, chroma and hue (degrees) of a cover. */
    data class Source(val l: Double, val c: Double, val h: Double)

    /** [ring] paints the waves, [ink] every text and icon. */
    data class Palette(val field: Int, val ring: Int, val ink: Int)

    /** A song without a cover: bands as fractions of the disc's radius. */
    data class Band(val from: Double, val to: Double, val color: Int)

    /** Black vinyl on cobalt grey: nothing to take a colour from yet. */
    val NEUTRAL = Source(0.6, 0.045, 285.0)

    private class Box {
        var w = 0.0
        var l = 0.0
        var c = 0.0
        var x = 0.0
        var y = 0.0
    }

    /**
     * The hue that weighs the most: every pixel goes to one of [BOXES] hue
     * boxes and weighs its own chroma. A cover with almost no colour gives a
     * warm grey instead of blowing up a tint nobody sees.
     */
    fun extract(pixels: IntArray): Source {
        if (pixels.isEmpty()) return NEUTRAL
        val boxes = Array(BOXES) { Box() }
        var total = 0.0
        var lightness = 0.0
        for (p in pixels) {
            val (l, c, h) = toLch(p)
            lightness += l / pixels.size
            if (c < 0.035 || l < 0.12) continue
            val w = c * (if (l > 0.97) 0.2 else 1.0)
            val box = boxes[(h / (360.0 / BOXES)).toInt() % BOXES]
            box.w += w
            box.l += l * w
            box.c += c * w
            box.x += cos(rad(h)) * w
            box.y += sin(rad(h)) * w
            total += w
        }
        // 9 is the threshold for a full 32×32 sample.
        if (total < 9.0 * pixels.size / (SAMPLE * SAMPLE)) return Source(lightness, 0.008, 80.0)
        val top = boxes.maxByOrNull { it.w } ?: return NEUTRAL
        return Source(top.l / top.w, top.c / top.w, degrees(top.y, top.x))
    }

    /** Without a cover the title decides: each song always gets the same hue. */
    fun fromTitle(title: String, artist: String): Source =
        Source(0.72, 0.15, (hash(title + artist) % 360).toDouble())

    fun bands(title: String, artist: String): List<Band> {
        val h = hash(title + artist)
        val hue = (h % 360).toDouble()
        val a = toArgb(0.78, 0.16, hue)
        val b = toArgb(0.62, 0.2, (hue + 60) % 360)
        val c = toArgb(0.9, 0.07, hue)
        return when (((h shr 5) % 3).toInt()) {
            0 -> listOf(Band(.36, .6, a), Band(.6, .68, b), Band(.8, .84, c))
            1 -> listOf(Band(.36, .46, b), Band(.5, .72, a), Band(.76, .79, c))
            else -> listOf(Band(.36, .52, c), Band(.52, .74, b), Band(.74, .88, a))
        }
    }

    /** [quiet] (paused, closed, nothing playing) turns the colour down. */
    fun palette(s: Source, dark: Boolean, quiet: Boolean): Palette {
        var l = if (dark) s.l.coerceIn(0.29, 0.4) else s.l.coerceIn(0.64, 0.87)
        var c = min(s.c * (if (dark) 0.95 else 1.05), if (dark) 0.13 else 0.2)
        if (quiet) {
            c *= 0.36
            l = if (dark) 0.28 else 0.88
        }
        val ink = if (dark) toArgb(0.965, min(c, 0.02), s.h) else toArgb(0.2, min(c, 0.05), s.h)
        var field = 0
        var ring = 0
        for (step in 0 until 40) {
            field = toArgb(l, c, s.h)
            ring = toArgb(l + (if (dark) 0.045 else 0.04), c * 0.96, s.h)
            if (min(contrast(ink, field), contrast(ink, ring)) >= MIN_CONTRAST) break
            l += if (dark) -0.01 else 0.01
        }
        return Palette(field, ring, ink)
    }

    fun contrast(a: Int, b: Int): Double {
        val x = luminance(a)
        val y = luminance(b)
        return (max(x, y) + 0.05) / (min(x, y) + 0.05)
    }

    // --------------------------------------------------------------- OKLCH

    private fun rad(degrees: Double) = degrees * PI / 180
    private fun degrees(y: Double, x: Double) = (atan2(y, x) * 180 / PI + 360) % 360

    private fun linear(channel: Int): Double {
        val v = channel / 255.0
        return if (v <= 0.04045) v / 12.92 else ((v + 0.055) / 1.055).pow(2.4)
    }

    private fun channel(linear: Double): Int {
        val v = linear.coerceIn(0.0, 1.0)
        val s = if (v <= 0.0031308) 12.92 * v else 1.055 * v.pow(1 / 2.4) - 0.055
        return (255 * s).roundToInt()
    }

    private fun luminance(argb: Int): Double =
        0.2126 * linear(argb shr 16 and 255) + 0.7152 * linear(argb shr 8 and 255) +
            0.0722 * linear(argb and 255)

    private fun toLch(argb: Int): Triple<Double, Double, Double> {
        val r = linear(argb shr 16 and 255)
        val g = linear(argb shr 8 and 255)
        val b = linear(argb and 255)
        val l = cbrt(.4122214708 * r + .5363325363 * g + .0514459929 * b)
        val m = cbrt(.2119034982 * r + .6806995451 * g + .1073969566 * b)
        val s = cbrt(.0883024619 * r + .2817188376 * g + .6299787005 * b)
        val x = 1.9779984951 * l - 2.428592205 * m + .4505937099 * s
        val y = .0259040371 * l + .7827717662 * m - .808675766 * s
        return Triple(
            .2104542553 * l + .793617785 * m - .0040720468 * s,
            hypot(x, y),
            degrees(y, x),
        )
    }

    /** Lowers the chroma until the colour exists in sRGB. */
    private fun toArgb(l: Double, chroma: Double, h: Double): Int {
        var c = max(chroma, 0.0)
        while (true) {
            val a = c * cos(rad(h))
            val b = c * sin(rad(h))
            val x = (l + .3963377774 * a + .2158037573 * b).pow(3)
            val y = (l - .1055613458 * a - .0638541728 * b).pow(3)
            val z = (l - .0894841775 * a - 1.291485548 * b).pow(3)
            val red = 4.0767416621 * x - 3.3077115913 * y + .2309699292 * z
            val green = -1.2684380046 * x + 2.6097574011 * y - .3413193965 * z
            val blue = -.0041960863 * x - .7034186147 * y + 1.707614701 * z
            val fits = abs(red - .5) <= .5005 && abs(green - .5) <= .5005 && abs(blue - .5) <= .5005
            if (fits || c == 0.0) {
                return (0xFF shl 24) or (channel(red) shl 16) or (channel(green) shl 8) or channel(blue)
            }
            c = max(c - .004, 0.0)
        }
    }

    private fun hash(text: String): Long =
        text.fold(7L) { h, ch -> (h * 31 + ch.code) and 0xFFFFFFFFL }
}
