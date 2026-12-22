package dev.spitifo

import android.graphics.Bitmap
import android.graphics.BitmapShader
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RadialGradient
import android.graphics.RectF
import android.graphics.Shader
import android.graphics.SweepGradient
import dev.spitifo.MediaControls.Disc
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Draws the record with the cover printed on it: one bitmap shared by the three
 * widget sizes, the only one an update carries. Measures are the mockup's
 * (.ux-sim/widgets-visual/maqueta.html): a 184-unit square, 208 wide for the
 * stack. Always off the main thread.
 */
object WidgetDisc {

    private const val UNITS = 184f
    private const val STACK_UNITS = 208f

    /** A song on a disc: its cover, or the bands its title gets. */
    class Face(val art: Bitmap?, val bands: List<WidgetColors.Band>)

    fun units(disc: Disc): Float = if (disc == Disc.STACK) STACK_UNITS else UNITS

    /**
     * [faces]: the song first, then the ones behind it (only for the stack).
     * [clip], in units, is the widget's own outline on Android 11, whose
     * launchers do not clip the corners.
     */
    fun draw(disc: Disc, faces: List<Face>, side: Int, clip: Path? = null): Bitmap {
        val scale = side / UNITS
        val out = Bitmap.createBitmap((units(disc) * scale).roundToInt(), side, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(out)
        canvas.scale(scale, scale)
        clip?.let { canvas.clipPath(it) }
        val face = faces.firstOrNull()
        when (disc) {
            Disc.SPIN -> record(canvas, 92f, 88f, face, turn = -19f, sheen = if (face?.art != null) .42f else .26f)
            Disc.STILL -> record(canvas, 92f, 88f, face, sheen = if (face?.art != null) .14f else .1f)
            Disc.BLANK -> record(canvas, 92f, 88f, null, sheen = .16f)
            Disc.FIRST -> record(canvas, 92f, 88f, null, sheen = .3f)
            Disc.SLEEVE -> sleeve(canvas, face)
            Disc.STACK -> {
                for (n in min(3, faces.size - 1) downTo 1) {
                    record(canvas, 92f + n * 13f, 70f, faces[n], turn = 28.6f * n, sheen = .12f)
                }
                record(canvas, 92f, 70f, face, sheen = .2f)
            }
        }
        return out
    }

    private fun record(
        canvas: Canvas, cx: Float, r: Float, face: Face?, turn: Float = 0f, sheen: Float, shadow: Boolean = true,
    ) {
        val cy = 92f
        if (shadow) {
            canvas.drawCircle(cx + 1, cy + 2, r + 4, fill().apply {
                shader = RadialGradient(
                    cx + 1, cy + 2, r + 4, intArrayOf(alpha(0, .4f), alpha(0, .4f), 0),
                    floatArrayOf(0f, r * .9f / (r + 4), 1f), Shader.TileMode.CLAMP,
                )
            })
        }
        canvas.drawCircle(cx, cy, r, fill(0xFF0C0C12.toInt()))
        val art = face?.art
        if (art != null) {
            canvas.drawCircle(cx, cy, r * .935f, fill().apply { shader = cover(art, cx, cy, r * .945f, turn) })
        } else {
            face?.bands?.forEach { band ->
                canvas.drawCircle(
                    cx, cy, ((band.from + band.to) / 2 * r).toFloat(),
                    line(band.color, ((band.to - band.from) * r).toFloat()),
                )
            }
        }
        val u = r / 88f
        val light = line(alpha(255, if (art != null) .085f else .1f), .75f * u)
        val dark = line(alpha(0, .2f), .75f * u)
        var groove = .37f * r
        var odd = false
        while (groove < .985f * r) {
            canvas.drawCircle(cx, cy, groove, if (odd) light else dark)
            groove += 1.9f * u
            odd = !odd
        }
        val gap = line(alpha(0, .26f), 1.5f * u)
        canvas.drawCircle(cx, cy, .62f * r, gap)
        canvas.drawCircle(cx, cy, .8f * r, gap)
        canvas.drawCircle(cx, cy, r, fill().apply { shader = shine(cx, cy, sheen) })
        canvas.drawCircle(cx, cy, r - .6f * u, line(alpha(255, .22f), u))
    }

    /** App closed: the record is put away and only its edge shows. */
    private fun sleeve(canvas: Canvas, face: Face?) {
        record(canvas, 105f, 78f, face, sheen = .2f, shadow = false)
        val box = RectF(14f, 14f, 170f, 170f)
        canvas.drawRoundRect(box, 9f, 9f, fill(0xFF222222.toInt()).apply {
            setShadowLayer(6f, 2f, 0f, alpha(0, .5f))
        })
        val art = face?.art ?: return
        canvas.drawRoundRect(box, 9f, 9f, fill().apply { shader = cover(art, 92f, 92f, 78f, 0f) })
        canvas.drawRoundRect(box, 9f, 9f, fill().apply {
            shader = LinearGradient(150f, 0f, 170f, 0f, alpha(255, 0f), alpha(255, .28f), Shader.TileMode.CLAMP)
        })
    }

    /** The cover, cropped to a square of half side [half] around the centre. */
    private fun cover(art: Bitmap, cx: Float, cy: Float, half: Float, turn: Float): Shader {
        val scale = half * 2 / min(art.width, art.height)
        return BitmapShader(art, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP).apply {
            setLocalMatrix(Matrix().apply {
                postTranslate(-art.width / 2f, -art.height / 2f)
                postScale(scale, scale)
                postRotate(turn)
                postTranslate(cx, cy)
            })
        }
    }

    private fun shine(cx: Float, cy: Float, a: Float): Shader {
        val stops = floatArrayOf(0f, .07f, .13f, .4f, .47f, .53f, .6f, .66f, .93f, 1f)
        val strength = floatArrayOf(1f, .35f, 0f, 0f, .4f, .75f, .25f, 0f, 0f, 1f)
        val colors = IntArray(stops.size) { alpha(255, a * strength[it]) }
        return SweepGradient(cx, cy, colors, stops).apply {
            setLocalMatrix(Matrix().apply { setRotate(-54.4f, cx, cy) })
        }
    }

    private fun alpha(grey: Int, a: Float) = Color.argb((a * 255).roundToInt(), grey, grey, grey)

    private fun fill(color: Int = Color.BLACK) =
        Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG or Paint.DITHER_FLAG).apply { this.color = color }

    private fun line(color: Int, width: Float) = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeWidth = width
        this.color = color
    }

    /**
     * [source] cropped to a square and scaled to [side] at most. Halved in
     * steps, or a big cover would come out jagged.
     */
    fun square(source: Bitmap, side: Int): Bitmap {
        val edge = min(source.width, source.height)
        var out = if (source.width == source.height) source
        else Bitmap.createBitmap(source, (source.width - edge) / 2, (source.height - edge) / 2, edge, edge)
        while (out.width > side) {
            val next = max(side, out.width / 2)
            out = Bitmap.createScaledBitmap(out, next, next, true)
        }
        return out
    }
}
