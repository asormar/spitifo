package dev.spitifo

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.BitmapShader
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.Shader
import android.os.Bundle
import android.os.SystemClock
import android.util.Log
import android.view.View
import android.widget.RemoteViews
import dev.spitifo.MediaControls.WidgetMode
import java.io.File
import java.io.FileOutputStream
import org.json.JSONObject

/** The three home screen widgets (D6-D10); all drawing lives in [PlayerWidgets]. */
abstract class PlayerWidgetProvider(private val size: PlayerWidgets.Size) : AppWidgetProvider() {
    override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) {
        PlayerWidgets.render(context, size, manager, ids)
    }

    override fun onAppWidgetOptionsChanged(
        context: Context, manager: AppWidgetManager, id: Int, options: Bundle?,
    ) {
        PlayerWidgets.render(context, size, manager, intArrayOf(id))
    }
}

class PlayerWidget4x1 : PlayerWidgetProvider(PlayerWidgets.Size.BAR)
class PlayerWidget2x2 : PlayerWidgetProvider(PlayerWidgets.Size.SQUARE)
class PlayerWidget4x2 : PlayerWidgetProvider(PlayerWidgets.Size.PANEL)

/**
 * Paints the widgets from the last snapshot the page reported.
 *
 * [PlaybackService] calls [publish] on every change (throttled to one repaint
 * per [MediaControls.WIDGET_TICK_MS] when only the position moves). The
 * snapshot and a small copy of the cover are also kept on disk, so a widget
 * the launcher asks to redraw after Android killed the process still shows the
 * last track, in the "closed" state where only play remains and it reopens the
 * app to carry on.
 */
object PlayerWidgets {

    private const val TAG = "Spitifo"
    private const val PREFS = "player_widgets"
    private const val KEY_STATE = "state"
    private const val ART_FILE = "widget_art.jpg"
    private const val ART_PX = 320

    enum class Size(val layout: Int, val provider: Class<out PlayerWidgetProvider>) {
        BAR(R.layout.widget_4x1, PlayerWidget4x1::class.java),
        SQUARE(R.layout.widget_2x2, PlayerWidget2x2::class.java),
        PANEL(R.layout.widget_4x2, PlayerWidget4x2::class.java),
    }

    /** What the widgets need of the player; [reportedAt] is elapsedRealtime. */
    data class State(
        val title: String = "",
        val artist: String = "",
        val playing: Boolean = false,
        val buffering: Boolean = false,
        val positionMs: Long = 0,
        val durationMs: Long = 0,
        val reportedAt: Long = 0,
        val liked: Boolean? = null,
        val shuffle: Boolean = false,
        val repeat: String = "off",
        val hasTrack: Boolean = false,
    )

    @Volatile private var memory: State? = null
    @Volatile private var memoryArt: Bitmap? = null
    @Volatile private var alive = false

    /** From the service, main thread. */
    fun publish(context: Context, state: State, isAlive: Boolean) {
        memory = state
        alive = isAlive
        save(context, state)
        updateAll(context)
    }

    /**
     * Keeps the snapshot for later (a pause or a seek) even when the repaint is
     * throttled: "closed" must show the last known position, not a 15 s photo.
     */
    fun remember(context: Context, state: State) {
        memory = state
        save(context, state)
    }

    /** The page has no track: the widgets invite to pick music. */
    fun clear(context: Context) {
        memory = State()
        memoryArt = null
        alive = false
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().remove(KEY_STATE).apply()
        File(context.filesDir, ART_FILE).delete()
        updateAll(context)
    }

    /**
     * The service is going away with a track loaded: paint "closed". [state]
     * is the service's live snapshot, so the closed widget keeps the position
     * the user actually reached instead of the last 15 s photo. While the app
     * was playing, the position is projected to now (the page reports it every
     * few seconds), then frozen.
     */
    fun closed(context: Context, state: State? = null) {
        val last = state ?: memory ?: load(context)
        alive = false
        if (last != null) {
            memory = last.copy(
                positionMs = currentPosition(last),
                playing = false,
                buffering = false,
            )
            memory?.let { save(context, it) }
        }
        updateAll(context)
    }

    /**
     * Forgets the cover at once (main thread): a track change must not pair the
     * new title with the old art while the new one downloads. The disk copy
     * goes too, so a process death in that gap does not bring it back.
     */
    fun clearArt(context: Context) {
        memoryArt = null
        File(context.filesDir, ART_FILE).delete()
    }

    /** Off the main thread (artwork executor): keeps a small cover for later. */
    fun storeArt(context: Context, source: Bitmap?, ifCurrent: (() -> Unit) -> Unit) {
        val file = File(context.filesDir, "$ART_FILE.tmp")
        if (source == null) {
            ifCurrent { clearArt(context) }
            return
        }
        val ratio = ART_PX.toFloat() / maxOf(source.width, source.height)
        val small = if (ratio < 1f) {
            Bitmap.createScaledBitmap(
                source,
                (source.width * ratio).toInt().coerceAtLeast(1),
                (source.height * ratio).toInt().coerceAtLeast(1),
                true,
            )
        } else {
            source
        }
        val written = try {
            FileOutputStream(file).use { small.compress(Bitmap.CompressFormat.JPEG, 88, it) }
        } catch (e: Exception) {
            Log.w(TAG, "could not keep the widget cover", e)
            false
        }
        var kept = false
        ifCurrent {
            memoryArt = small
            if (written) kept = file.renameTo(File(context.filesDir, ART_FILE))
        }
        if (!kept) file.delete()
    }

    fun updateAll(context: Context) {
        val manager = AppWidgetManager.getInstance(context) ?: return
        for (size in Size.values()) {
            val ids = manager.getAppWidgetIds(ComponentName(context, size.provider))
            if (ids.isNotEmpty()) render(context, size, manager, ids)
        }
    }

    fun render(context: Context, size: Size, manager: AppWidgetManager, ids: IntArray) {
        val state = memory ?: load(context)?.also { memory = it } ?: State()
        // A fresh process (the launcher woke the provider) has no service yet.
        val live = alive && PlaybackService.isAlive()
        val art = if (state.hasTrack) (memoryArt ?: loadArt(context)?.also { memoryArt = it }) else null
        val views = try {
            build(context, size, state, live, art)
        } catch (e: Exception) {
            Log.w(TAG, "could not build the widget", e)
            return
        }
        for (id in ids) {
            try {
                manager.updateAppWidget(id, views)
            } catch (e: Exception) {
                Log.w(TAG, "could not update widget $id", e)
            }
        }
    }

    // ---------------------------------------------------------------- views

    private fun build(context: Context, size: Size, s: State, live: Boolean, art: Bitmap?): RemoteViews {
        val mode = MediaControls.widgetMode(s.hasTrack, s.playing, s.buffering, live)
        val controls = MediaControls.widgetControls(mode)
        val v = RemoteViews(context.packageName, size.layout)
        val empty = mode == WidgetMode.EMPTY
        v.setOnClickPendingIntent(android.R.id.background, openApp(context, null))

        when (size) {
            Size.BAR -> {
                v.setTextViewText(R.id.widget_title, if (empty) "Nada suena ahora" else s.title)
                v.setTextViewText(R.id.widget_subtitle, MediaControls.widgetSubtitle(mode, s.artist, compact = false))
                cover(context, v, R.id.widget_cover, art, empty, 48)
                v.setViewVisibility(R.id.widget_open, if (empty) View.VISIBLE else View.GONE)
                v.setOnClickPendingIntent(R.id.widget_open, openApp(context, null))
                v.setViewVisibility(R.id.widget_play, if (empty) View.GONE else View.VISIBLE)
                transport(context, v, controls.showTransport)
                play(context, v, R.id.widget_play, controls)
            }
            Size.SQUARE -> {
                v.setViewVisibility(R.id.widget_empty, if (empty) View.VISIBLE else View.GONE)
                val content = if (empty) View.GONE else View.VISIBLE
                for (id in intArrayOf(R.id.widget_art, R.id.widget_shade, R.id.widget_text, R.id.widget_play)) {
                    v.setViewVisibility(id, content)
                }
                v.setOnClickPendingIntent(R.id.widget_open, openApp(context, null))
                if (!empty) {
                    v.setTextViewText(R.id.widget_title, s.title)
                    v.setTextViewText(R.id.widget_subtitle, MediaControls.widgetSubtitle(mode, s.artist, compact = true))
                    if (art != null) v.setImageViewBitmap(R.id.widget_art, art)
                    else v.setImageViewResource(R.id.widget_art, R.drawable.bg_widget_art)
                    play(context, v, R.id.widget_play, controls)
                }
            }
            Size.PANEL -> panel(context, v, s, mode, controls, art)
        }
        return v
    }

    private fun panel(
        context: Context, v: RemoteViews, s: State, mode: WidgetMode,
        controls: MediaControls.WidgetControls, art: Bitmap?,
    ) {
        val empty = mode == WidgetMode.EMPTY
        val closed = mode == WidgetMode.CLOSED
        v.setTextViewText(R.id.widget_title, if (empty) "Nada suena ahora" else s.title)
        v.setTextViewText(
            R.id.widget_subtitle,
            if (empty) "Tus Me gusta te esperan" else s.artist,
        )
        cover(context, v, R.id.widget_cover, art, empty, 60)

        v.setViewVisibility(R.id.widget_empty, if (empty) View.VISIBLE else View.GONE)
        v.setOnClickPendingIntent(R.id.widget_mix, openApp(context, MediaControls.COMMAND_SHUFFLE_LIKES))
        v.setOnClickPendingIntent(R.id.widget_open, openApp(context, null))

        v.setViewVisibility(R.id.widget_closed, if (closed) View.VISIBLE else View.GONE)
        if (closed) {
            v.setTextViewText(R.id.widget_closed_text, MediaControls.closedMessage(s.positionMs))
            v.setOnClickPendingIntent(R.id.widget_resume, openApp(context, MediaControls.COMMAND_PLAY))
        }

        val live = controls.showToggles
        v.setViewVisibility(R.id.widget_progress_row, if (live) View.VISIBLE else View.GONE)
        v.setViewVisibility(R.id.widget_controls, if (live) View.VISIBLE else View.GONE)
        v.setViewVisibility(R.id.widget_like, if (live && s.liked != null) View.VISIBLE else View.GONE)
        if (!live) return

        val liked = s.liked == true
        v.setImageViewResource(R.id.widget_like, if (liked) R.drawable.ic_heart_fill else R.drawable.ic_heart)
        v.setContentDescription(R.id.widget_like, if (liked) "Quitar de Me gusta" else "Añadir a Me gusta")
        v.setOnClickPendingIntent(R.id.widget_like, PlaybackService.actionIntent(context, MediaControls.LIKE))

        v.setImageViewResource(R.id.widget_shuffle, if (s.shuffle) R.drawable.ic_shuffle_fill else R.drawable.ic_shuffle)
        v.setContentDescription(R.id.widget_shuffle, if (s.shuffle) "Desactivar aleatorio" else "Activar aleatorio")
        v.setOnClickPendingIntent(R.id.widget_shuffle, PlaybackService.actionIntent(context, MediaControls.SHUFFLE))

        v.setImageViewResource(
            R.id.widget_repeat,
            when (s.repeat) {
                "one" -> R.drawable.ic_repeat_one_fill
                "all" -> R.drawable.ic_repeat_fill
                else -> R.drawable.ic_repeat
            },
        )
        v.setContentDescription(R.id.widget_repeat, MediaControls.repeatLabel(s.repeat))
        v.setOnClickPendingIntent(R.id.widget_repeat, PlaybackService.actionIntent(context, MediaControls.REPEAT))

        transport(context, v, true)
        play(context, v, R.id.widget_play, controls)

        // The bar moves in steps (each repaint); the elapsed time counts on its own.
        val position = currentPosition(s)
        v.setProgressBar(R.id.widget_progress, 1000, MediaControls.progressPermille(position, s.durationMs), false)
        val running = s.playing && !s.buffering
        v.setChronometer(R.id.widget_elapsed, SystemClock.elapsedRealtime() - position, null, running)
        v.setTextViewText(R.id.widget_duration, if (s.durationMs > 0) MediaControls.clock(s.durationMs) else "")
    }

    private fun currentPosition(s: State): Long = MediaControls.currentPosition(
        positionMs = s.positionMs,
        reportedAt = s.reportedAt,
        now = SystemClock.elapsedRealtime(),
        playing = s.playing,
        buffering = s.buffering,
        durationMs = s.durationMs,
    )

    private fun transport(context: Context, v: RemoteViews, show: Boolean) {
        val vis = if (show) View.VISIBLE else View.GONE
        v.setViewVisibility(R.id.widget_prev, vis)
        v.setViewVisibility(R.id.widget_next, vis)
        if (!show) return
        v.setOnClickPendingIntent(R.id.widget_prev, PlaybackService.actionIntent(context, "prev"))
        v.setOnClickPendingIntent(R.id.widget_next, PlaybackService.actionIntent(context, "next"))
    }

    private fun play(context: Context, v: RemoteViews, id: Int, c: MediaControls.WidgetControls) {
        v.setImageViewResource(id, if (c.showPause) R.drawable.ic_widget_pause else R.drawable.ic_widget_play)
        v.setContentDescription(id, c.playLabel)
        v.setOnClickPendingIntent(
            id,
            when {
                c.playOpensApp -> openApp(context, MediaControls.COMMAND_PLAY)
                c.showPause -> PlaybackService.actionIntent(context, "pause")
                else -> PlaybackService.actionIntent(context, "play")
            },
        )
    }

    private fun cover(context: Context, v: RemoteViews, id: Int, art: Bitmap?, empty: Boolean, sizeDp: Int) {
        when {
            empty -> v.setImageViewResource(id, R.drawable.bg_widget_disc)
            art != null -> v.setImageViewBitmap(id, rounded(art, context, sizeDp))
            else -> v.setImageViewResource(id, R.drawable.bg_widget_cover)
        }
    }

    /** RemoteViews cannot clip an ImageView before Android 12: round the pixels. */
    private fun rounded(src: Bitmap, context: Context, sizeDp: Int): Bitmap {
        val side = minOf(src.width, src.height)
        val out = Bitmap.createBitmap(side, side, Bitmap.Config.ARGB_8888)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            shader = BitmapShader(src, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP).apply {
                setLocalMatrix(
                    android.graphics.Matrix().apply {
                        setTranslate(-(src.width - side) / 2f, -(src.height - side) / 2f)
                    },
                )
            }
        }
        val radiusDp = context.resources.getDimension(R.dimen.widget_inner_radius) /
            context.resources.displayMetrics.density
        val r = side * (radiusDp / sizeDp)
        Canvas(out).drawRoundRect(RectF(0f, 0f, side.toFloat(), side.toFloat()), r, r, paint)
        return out
    }

    /**
     * Opens spitifo; [command] (play or shuffle-likes) is what the page does
     * once it is up. One request code per command, or the extras would be
     * shared by every PendingIntent of MainActivity.
     */
    private fun openApp(context: Context, command: String?): PendingIntent {
        val intent = Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        if (command != null) intent.putExtra(MediaControls.EXTRA_COMMAND, command)
        val code = when (command) {
            MediaControls.COMMAND_PLAY -> 41
            MediaControls.COMMAND_SHUFFLE_LIKES -> 42
            else -> 40
        }
        return PendingIntent.getActivity(
            context, code, intent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
    }

    // ---------------------------------------------------------- persistence

    private fun save(context: Context, s: State) {
        val o = JSONObject()
            .put("title", s.title)
            .put("artist", s.artist)
            .put("position", s.positionMs)
            .put("duration", s.durationMs)
            .put("shuffle", s.shuffle)
            .put("repeat", s.repeat)
            .put("hasTrack", s.hasTrack)
        if (s.liked != null) o.put("liked", s.liked)
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putString(KEY_STATE, o.toString()).apply()
    }

    private fun load(context: Context): State? {
        val raw = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .getString(KEY_STATE, null) ?: return null
        return try {
            val o = JSONObject(raw)
            State(
                title = o.optString("title", ""),
                artist = o.optString("artist", ""),
                positionMs = o.optLong("position", 0),
                durationMs = o.optLong("duration", 0),
                liked = if (o.has("liked")) o.optBoolean("liked") else null,
                shuffle = o.optBoolean("shuffle", false),
                repeat = MediaControls.repeatMode(o.optString("repeat", "off")),
                hasTrack = o.optBoolean("hasTrack", false),
            )
        } catch (e: Exception) {
            null
        }
    }

    private fun loadArt(context: Context): Bitmap? {
        val file = File(context.filesDir, ART_FILE)
        if (!file.isFile) return null
        return try {
            BitmapFactory.decodeFile(file.path)
        } catch (e: Exception) {
            null
        }
    }
}
