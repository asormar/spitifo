package dev.spitifo

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Path
import android.graphics.Point
import android.hardware.display.DisplayManager
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.os.Process
import android.os.SystemClock
import android.util.Log
import android.view.Display
import android.view.View
import android.widget.RemoteViews
import dev.spitifo.MediaControls.Art
import dev.spitifo.MediaControls.Disc
import dev.spitifo.MediaControls.Hub
import dev.spitifo.MediaControls.HubAction
import dev.spitifo.MediaControls.WidgetFit
import dev.spitifo.MediaControls.WidgetLook
import dev.spitifo.MediaControls.WidgetMode
import dev.spitifo.MediaControls.WidgetSize
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.math.roundToInt
import org.json.JSONArray
import org.json.JSONObject

/** The three home screen widgets; all drawing lives in [PlayerWidgets]. */
abstract class PlayerWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) {
        val pending = goAsync()
        PlayerWidgets.placed(context, ids) { pending.finish() }
    }

    override fun onAppWidgetOptionsChanged(
        context: Context, manager: AppWidgetManager, id: Int, options: Bundle?,
    ) {
        val pending = goAsync()
        PlayerWidgets.placed(context, intArrayOf(id)) { pending.finish() }
    }

    override fun onDeleted(context: Context, ids: IntArray) {
        val pending = goAsync()
        PlayerWidgets.removed(context) { pending.finish() }
    }
}

class PlayerWidget4x1 : PlayerWidgetProvider()
class PlayerWidget2x2 : PlayerWidgetProvider()
class PlayerWidget4x2 : PlayerWidgetProvider()

/**
 * Paints the widgets from the last snapshot the page reported.
 *
 * Everything happens on one background thread, in order, so neither the main
 * thread nor the audio waits for a drawing. An update carries the record's
 * bitmap only when the record or its colour changes (a song, a cover, play or
 * pause, the app closing); toggles and the progress bar travel alone through
 * `partiallyUpdateAppWidget`. With no widget placed nothing is drawn or kept,
 * except the texts of the last songs ([RecentSongs]).
 *
 * The snapshot and the cover are also on disk, so a widget the launcher asks to
 * redraw after Android killed the process still shows the last track, in the
 * "closed" state where only play remains and it reopens the app to carry on.
 */
object PlayerWidgets {

    private const val TAG = "Spitifo"
    private const val PREFS = "player_widgets"
    private const val KEY_STATE = "state"
    private const val ART_FILE = "widget_art.jpg"
    private const val RECENT_DIR = "widget_recent"
    private const val RECENT_ART_PX = 320
    /** How long a closing app waits for its widgets to say so. */
    private const val CLOSE_WAIT_MS = 600L

    private val providers = mapOf(
        WidgetSize.BAR to PlayerWidget4x1::class.java,
        WidgetSize.SQUARE to PlayerWidget2x2::class.java,
        WidgetSize.PANEL to PlayerWidget4x2::class.java,
    )

    /** What the widgets need of the player; [reportedAt] is elapsedRealtime. */
    data class State(
        val id: String = "",
        val title: String = "",
        val artist: String = "",
        val artwork: String = "",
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

    private val worker = Executors.newSingleThreadExecutor { job ->
        Thread({
            Process.setThreadPriority(Process.THREAD_PRIORITY_BACKGROUND)
            job.run()
        }, "spitifo-widgets").apply { isDaemon = true }
    }

    /** False only when it is known that no widget is placed. */
    @Volatile private var mayBePlaced = true

    @Volatile private var recentSongs: RecentSongs? = null

    // Only the worker touches these.
    private var state: State? = null
    private var alive = false
    private var seenScale = 0f
    private var seenNight = -1
    private var art: Bitmap? = null
    /** The artwork [art] answers for (also when it failed); null: none yet. */
    private var artFor: String? = null
    private var colour: Pair<String, WidgetColors.Source>? = null
    private var disc: Pair<String, Bitmap>? = null
    /** Per widget id, what its last full update looked like. */
    private val painted = HashMap<Int, String>()

    private fun recents(context: Context): RecentSongs = recentSongs ?: synchronized(this) {
        recentSongs ?: RecentSongs(File(context.noBackupFilesDir, RECENT_DIR)).also { recentSongs = it }
    }

    private fun post(what: String, job: () -> Unit) {
        worker.execute {
            try {
                job()
            } catch (e: Exception) {
                Log.w(TAG, "widgets: could not $what", e)
            }
        }
    }

    // -------------------------------------------------------------- events

    /** The song, its state or a toggle changed. */
    fun publish(context: Context, next: State) {
        if (!mayBePlaced) return
        val app = context.applicationContext
        post("publish") {
            alive = true
            state = next
            if (placedIds(app).isEmpty()) return@post
            save(app, next)
            paintAll(app)
        }
    }

    /** Only time went by: the bar moves, and nobody sees it with the screen off. */
    fun tick(context: Context, next: State) {
        if (!mayBePlaced) return
        val app = context.applicationContext
        if (app.getSystemService(PowerManager::class.java)?.isInteractive == false) return
        post("move the progress") {
            state = next
            save(app, next)
            if (!alive) {
                // Painted "closed" (the task was swiped away) but it still sounds.
                alive = true
                paintAll(app)
                return@post
            }
            val manager = AppWidgetManager.getInstance(app) ?: return@post
            for (id in ids(app, manager, WidgetSize.PANEL)) {
                // A widget with no full update yet has nothing to move.
                if (id !in painted) continue
                val fit = fit(app, manager, WidgetSize.PANEL, id)
                val views = RemoteViews(app.packageName, layout(WidgetSize.PANEL, fit))
                progress(views, next)
                manager.partiallyUpdateAppWidget(id, views)
            }
        }
    }

    /** Keeps the snapshot (a pause, a seek): "closed" shows where it stopped. */
    fun remember(context: Context, next: State) {
        if (!mayBePlaced) return
        val app = context.applicationContext
        post("keep the position") {
            state = next
            save(app, next)
        }
    }

    /** A song started to sound: it is the last one from now on. */
    fun played(context: Context, id: String, title: String, artist: String, track: String) {
        val app = context.applicationContext
        post("remember the song") {
            recents(app).remember(RecentSongs.Song(id, title, artist, track))
            keepRecentArt(app, id)
        }
    }

    /** The cover of [artwork] arrived, or there is none ([source] is null). */
    fun artwork(context: Context, artwork: String, source: Bitmap?) {
        if (!mayBePlaced) return
        val app = context.applicationContext
        post("keep the cover") {
            // A late download for a song that is gone.
            if (state?.artwork != artwork || placedIds(app).isEmpty()) return@post
            takeArt(app, artwork, source)
            paintAll(app)
        }
    }

    /** The page has no track: the widgets offer the last song. */
    fun clear(context: Context) {
        val app = context.applicationContext
        post("clear") {
            state = State()
            dropArt(app)
            app.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().remove(KEY_STATE).apply()
            paintAll(app)
        }
    }

    /**
     * The service is going away with a track loaded: paint "closed". [last] is
     * the service's live snapshot, so the widget keeps the position the user
     * actually reached. Waits a moment for the drawing, because the process may
     * be gone right after this returns.
     */
    fun closed(context: Context, last: State? = null) {
        if (!mayBePlaced) return
        val app = context.applicationContext
        val done = CountDownLatch(1)
        post("close") {
            try {
                alive = false
                val stopped = (last ?: current(app)).let {
                    it.copy(positionMs = currentPosition(it), playing = false, buffering = false)
                }
                state = stopped
                if (placedIds(app).isEmpty()) return@post
                if (stopped.hasTrack) save(app, stopped)
                paintAll(app)
            } finally {
                done.countDown()
            }
        }
        done.await(CLOSE_WAIT_MS, TimeUnit.MILLISECONDS)
    }

    /** From the launcher: placed, resized, or it lost its views. */
    fun placed(context: Context, ids: IntArray, done: () -> Unit) {
        mayBePlaced = true
        val app = context.applicationContext
        post("paint") {
            try {
                val manager = AppWidgetManager.getInstance(app) ?: return@post
                PlaybackService.snapshot()?.let { (live, cover) ->
                    // Placed while the app plays: nothing was kept until now.
                    if (state?.hasTrack != true || !alive) {
                        alive = true
                        state = live
                        save(app, live)
                    }
                    if (artFor != live.artwork && cover != null) takeArt(app, live.artwork, cover)
                }
                for (size in WidgetSize.values()) {
                    for (id in ids(app, manager, size)) {
                        if (id in ids) paint(app, manager, size, id, full = true)
                    }
                }
            } finally {
                done()
            }
        }
    }

    fun removed(context: Context, done: () -> Unit) {
        val app = context.applicationContext
        post("forget the removed widget") {
            try {
                val left = placedIds(app)
                painted.keys.retainAll(left.toSet())
                if (left.isNotEmpty()) return@post
                dropArt(app)
                app.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().remove(KEY_STATE).apply()
            } finally {
                done()
            }
        }
    }

    /**
     * The text size changed: titles go to one line or back. On Android 11, also
     * the dark mode, which has no colours for both modes in one update.
     */
    fun configurationChanged(context: Context, config: Configuration) {
        if (!mayBePlaced) return
        val app = context.applicationContext
        val scale = config.fontScale
        val night = config.uiMode and Configuration.UI_MODE_NIGHT_MASK
        post("follow the system settings") {
            val rescaled = scale != seenScale
            val recoloured = night != seenNight && Build.VERSION.SDK_INT < Build.VERSION_CODES.S
            seenScale = scale
            seenNight = night
            if (!rescaled && !recoloured) return@post
            if (recoloured) painted.clear()
            paintAll(app)
        }
    }

    private fun largeText(context: Context) = context.resources.configuration.fontScale > 1.3f

    // --------------------------------------------- the page's side (WebView)

    /** The last songs' tracks, newest first, as the page gave them. */
    fun recentTracks(context: Context): String = recents(context.applicationContext).tracksJson()

    /** [json]: the ids that are no longer in the library. */
    fun forgetTracks(context: Context, json: String) {
        val app = context.applicationContext
        post("forget songs") {
            val list = JSONArray(json)
            val gone = List(list.length()) { list.optString(it) }
            if (recents(app).forget(gone) && state?.hasTrack != true) paintAll(app)
        }
    }

    // ------------------------------------------------------------ painting

    private fun ids(context: Context, manager: AppWidgetManager, size: WidgetSize): IntArray =
        manager.getAppWidgetIds(ComponentName(context, providers.getValue(size)))

    private fun placedIds(context: Context): List<Int> {
        val manager = AppWidgetManager.getInstance(context)
        val all = if (manager == null) emptyList() else WidgetSize.values().flatMap { ids(context, manager, it).toList() }
        mayBePlaced = all.isNotEmpty()
        return all
    }

    private fun paintAll(context: Context) {
        val manager = AppWidgetManager.getInstance(context) ?: return
        for (size in WidgetSize.values()) {
            for (id in ids(context, manager, size)) paint(context, manager, size, id, full = false)
        }
        // The launcher has its copy: ours would only take memory.
        disc = null
    }

    private fun current(context: Context): State =
        state ?: (load(context) ?: State()).also { state = it }

    private fun paint(context: Context, manager: AppWidgetManager, size: WidgetSize, id: Int, full: Boolean) {
        val s = current(context)
        val recent = if (s.hasTrack) emptyList() else recents(context).list()
        val mode = MediaControls.widgetMode(
            s.hasTrack, s.playing, s.buffering, alive && PlaybackService.isAlive(), recent.isNotEmpty(),
        )
        val artState = artState(context, s, mode)
        val look = MediaControls.widgetLook(mode, artState)
        val fit = fit(context, manager, size, id)
        val faceKey = when {
            mode == WidgetMode.RECENT -> recent.joinToString("\n") { it.id }
            !look.coloured -> ""
            artState == Art.READY -> s.artwork
            else -> "${s.title}\n${s.artist}"
        }
        val discKey = "${look.disc}\n$faceKey"
        val key = "$size $fit $look\n$faceKey"
        val repaint = full || painted[id] != key
        val views = RemoteViews(context.packageName, layout(size, fit))
        if (repaint) {
            val started = SystemClock.elapsedRealtimeNanos()
            val bitmap = disc(context, discKey, look.disc, s, recent, artState, size, fit)
            views.setImageViewBitmap(R.id.widget_disc, bitmap)
            if (BuildConfig.DEBUG) {
                val ms = (SystemClock.elapsedRealtimeNanos() - started) / 1_000_000.0
                Log.d(TAG, "widget $size $fit $mode: ${bitmap.allocationByteCount} B of ${bitmapLimit(context)}, disc in $ms ms")
            }
        }
        val source = source(context, look, s, recent, artState)
        colours(context, views, size, look, source)
        content(context, views, size, fit, cell(context, manager, id).second, mode, s, recent.firstOrNull())
        if (repaint) {
            manager.updateAppWidget(id, views)
            painted[id] = key
        } else {
            manager.partiallyUpdateAppWidget(id, views)
        }
    }

    private fun disc(
        context: Context, key: String, kind: Disc, s: State, recent: List<RecentSongs.Song>,
        artState: Art, size: WidgetSize, fit: WidgetFit,
    ): Bitmap {
        val clip = if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) corner(context, size, fit) else null
        disc?.let { (known, bitmap) -> if (known == key && clip == null) return bitmap }
        val faces = when (kind) {
            Disc.BLANK, Disc.FIRST -> emptyList()
            Disc.STACK -> recent.map { song ->
                WidgetDisc.Face(recentArt(context, song.id), WidgetColors.bands(song.title, song.artist))
            }
            // [art] may still be the previous song's when this one has none.
            else -> listOf(WidgetDisc.Face(art.takeIf { artState == Art.READY }, WidgetColors.bands(s.title, s.artist)))
        }
        val bitmap = WidgetDisc.draw(kind, faces, MediaControls.discSide(bitmapLimit(context)), clip)
        disc = key to bitmap
        return bitmap
    }

    private fun source(
        context: Context, look: WidgetLook, s: State, recent: List<RecentSongs.Song>, artState: Art,
    ): WidgetColors.Source {
        if (!look.coloured) return WidgetColors.NEUTRAL
        val song = recent.firstOrNull()
        val key = song?.id ?: s.artwork
        val cover = { if (song != null) recentArt(context, song.id) else art }
        if (song == null && artState != Art.READY) return WidgetColors.fromTitle(s.title, s.artist)
        colour?.let { (known, source) -> if (known == key) return source }
        val bitmap = cover() ?: return WidgetColors.fromTitle(song?.title ?: s.title, song?.artist ?: s.artist)
        val small = WidgetDisc.square(bitmap, WidgetColors.SAMPLE)
        val pixels = IntArray(small.width * small.height)
        small.getPixels(pixels, 0, small.width, 0, 0, small.width, small.height)
        return WidgetColors.extract(pixels).also { colour = key to it }
    }

    private fun bitmapLimit(context: Context): Long {
        val screen = Point()
        @Suppress("DEPRECATION")
        context.getSystemService(DisplayManager::class.java)
            ?.getDisplay(Display.DEFAULT_DISPLAY)?.getRealSize(screen)
        return MediaControls.bitmapLimit(screen.x, screen.y)
    }

    /**
     * Where the record and the texts sit, in dp, as in the layouts: centre and
     * radius of the disc, then the text's left and top.
     */
    private class Box(val cx: Float, val cy: Float, val r: Float, val left: Int, val top: Int, val bottom: Int)

    private fun box(size: WidgetSize, fit: WidgetFit): Box = when (size) {
        WidgetSize.BAR -> Box(44f, 38f, 57f, 112, 0, 0)
        WidgetSize.SQUARE -> when (fit) {
            WidgetFit.SMALL -> Box(40f, 32f, 46f, 14, 0, 0)
            WidgetFit.TALL -> Box(54f, 66f, 78f, 14, 0, 0)
            WidgetFit.REGULAR -> Box(56f, 46f, 66f, 14, 0, 0)
            WidgetFit.LARGE -> Box(68f, 56f, 82f, 14, 0, 0)
        }
        WidgetSize.PANEL -> when (fit) {
            WidgetFit.SMALL -> Box(46f, 46f, 58f, 116, 12, 63)
            WidgetFit.TALL -> Box(50f, 60f, 78f, 140, 16, 66)
            WidgetFit.REGULAR -> Box(58f, 58f, 82f, 154, 14, 60)
            WidgetFit.LARGE -> Box(72f, 72f, 106f, 192, 20, 73)
        }
    }

    private fun layout(size: WidgetSize, fit: WidgetFit): Int = when (size) {
        WidgetSize.BAR -> R.layout.widget_4x1
        WidgetSize.SQUARE -> when (fit) {
            WidgetFit.SMALL -> R.layout.widget_2x2_small
            WidgetFit.TALL -> R.layout.widget_2x2_tall
            WidgetFit.REGULAR -> R.layout.widget_2x2
            WidgetFit.LARGE -> R.layout.widget_2x2_large
        }
        WidgetSize.PANEL -> when (fit) {
            WidgetFit.SMALL -> R.layout.widget_4x2_small
            WidgetFit.TALL -> R.layout.widget_4x2_tall
            WidgetFit.REGULAR -> R.layout.widget_4x2
            WidgetFit.LARGE -> R.layout.widget_4x2_large
        }
    }

    /** The widget's rounded outline seen from the disc's own bitmap. */
    private fun corner(context: Context, size: WidgetSize, fit: WidgetFit): Path {
        val b = box(size, fit)
        val k = b.r / 88f
        val radius = context.resources.getDimension(R.dimen.widget_radius) / density(context) / k
        val x = -(b.cx - 92 * k) / k
        val y = -(b.cy - 92 * k) / k
        // The bar is centred in a cell of unknown height: only its left side.
        val bottom = if (size == WidgetSize.BAR) y + 76 / k else y + 1000f
        return Path().apply { addRoundRect(x, y, x + 1000f, bottom, radius, radius, Path.Direction.CW) }
    }

    private fun density(context: Context) = context.resources.displayMetrics.density

    /** The cell's size now, as the launcher tells it. */
    private fun cell(context: Context, manager: AppWidgetManager, id: Int): Pair<Int, Int> {
        val o = manager.getAppWidgetOptions(id) ?: return 0 to 0
        val portrait = context.resources.configuration.orientation != Configuration.ORIENTATION_LANDSCAPE
        val width = if (portrait) AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH else AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH
        val height = if (portrait) AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT else AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT
        return o.getInt(width) to o.getInt(height)
    }

    private fun fit(context: Context, manager: AppWidgetManager, size: WidgetSize, id: Int): WidgetFit {
        val (width, height) = cell(context, manager, id)
        return MediaControls.widgetFit(size, width, height)
    }

    // --------------------------------------------------------------- views

    /** Android 12+ keeps both colours and the launcher follows the mode. */
    private fun colour(context: Context, v: RemoteViews, id: Int, method: String, light: Int, dark: Int) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            v.setColorInt(id, method, light, dark)
        } else {
            val night = context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK ==
                Configuration.UI_MODE_NIGHT_YES
            v.setInt(id, method, if (night) dark else light)
        }
    }

    private fun colours(
        context: Context, v: RemoteViews, size: WidgetSize, look: WidgetLook, source: WidgetColors.Source,
    ) {
        val light = WidgetColors.palette(source, dark = false, quiet = look.quiet)
        val dark = WidgetColors.palette(source, dark = true, quiet = look.quiet)
        fun tint(id: Int, pick: (WidgetColors.Palette) -> Int) =
            colour(context, v, id, "setColorFilter", pick(light), pick(dark))
        fun write(id: Int, pick: (WidgetColors.Palette) -> Int) =
            colour(context, v, id, "setTextColor", pick(light), pick(dark))

        tint(R.id.widget_field) { it.field }
        tint(R.id.widget_waves) { it.ring }
        // Android 11 launchers do not clip the corners, and waves reach them.
        val waves = look.waves && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
        v.setViewVisibility(R.id.widget_waves, if (waves) View.VISIBLE else View.GONE)
        write(R.id.widget_title) { it.ink }
        write(R.id.widget_subtitle) { it.ink }
        if (size == WidgetSize.SQUARE) return
        tint(R.id.widget_prev) { it.ink }
        tint(R.id.widget_next) { it.ink }
        tint(R.id.widget_pill_shape) { it.ink }
        tint(R.id.widget_pill_icon) { it.field }
        write(R.id.widget_pill_text) { it.field }
        if (size == WidgetSize.BAR) return
        for (id in intArrayOf(R.id.widget_eyebrow, R.id.widget_message, R.id.widget_elapsed, R.id.widget_duration)) {
            write(id) { it.ink }
        }
        for (id in intArrayOf(R.id.widget_track, R.id.widget_progress, R.id.widget_like)) tint(id) { it.ink }
        val s = state ?: return
        tint(R.id.widget_shuffle_on) { it.ink }
        tint(R.id.widget_repeat_on) { it.ink }
        tint(R.id.widget_shuffle) { if (s.shuffle) it.field else it.ink }
        tint(R.id.widget_repeat) { if (s.repeat != "off") it.field else it.ink }
    }

    private fun show(v: RemoteViews, id: Int, visible: Boolean) =
        v.setViewVisibility(id, if (visible) View.VISIBLE else View.GONE)

    private fun content(
        context: Context, v: RemoteViews, size: WidgetSize, fit: WidgetFit, height: Int, mode: WidgetMode,
        s: State, recent: RecentSongs.Song?,
    ) {
        val title = recent?.title ?: s.title
        val artist = recent?.artist ?: s.artist
        v.setTextViewText(R.id.widget_title, MediaControls.widgetTitle(mode, size, title))
        v.setTextViewText(R.id.widget_subtitle, MediaControls.widgetSubtitle(mode, size, artist))
        v.setContentDescription(android.R.id.background, MediaControls.widgetDescription(mode, title, artist))
        // "Toca para seguir": closed, the whole widget keeps that promise.
        val command = if (mode == WidgetMode.CLOSED) MediaControls.COMMAND_PLAY else null
        v.setOnClickPendingIntent(android.R.id.background, openApp(context, command))

        val hub = MediaControls.widgetHub(mode)
        v.setImageViewResource(
            R.id.widget_play,
            when (hub.icon) {
                Hub.PLAY -> R.drawable.ic_widget_play
                Hub.PAUSE -> R.drawable.ic_widget_pause
                Hub.DOTS -> R.drawable.ic_widget_dots
            },
        )
        v.setContentDescription(R.id.widget_play, hub.label)
        v.setOnClickPendingIntent(
            R.id.widget_play,
            when (hub.action) {
                HubAction.PLAY -> PlaybackService.actionIntent(context, "play")
                HubAction.PAUSE -> PlaybackService.actionIntent(context, "pause")
                HubAction.OPEN -> openApp(context, null)
                HubAction.OPEN_AND_PLAY -> openApp(context, MediaControls.COMMAND_PLAY)
                HubAction.OPEN_AND_REPLAY -> openApp(context, MediaControls.COMMAND_REPLAY)
            },
        )
        when (size) {
            WidgetSize.BAR -> bar(context, v, fit, mode)
            WidgetSize.SQUARE -> {
                // Only the tall one has room for a third line: the title's, or
                // the hint's when it does not fit in a narrow cell.
                val tall = fit == WidgetFit.TALL
                val hint = mode == WidgetMode.RECENT
                v.setInt(R.id.widget_title, "setMaxLines", if (tall && !hint && !largeText(context)) 2 else 1)
                v.setInt(R.id.widget_subtitle, "setMaxLines", if (tall && hint && !largeText(context)) 2 else 1)
            }
            WidgetSize.PANEL -> panel(context, v, fit, height, mode, s)
        }
    }

    private fun padding(context: Context, v: RemoteViews, left: Int, top: Int, right: Int, bottom: Int) {
        val d = density(context)
        fun px(dp: Int) = (dp * d).roundToInt()
        v.setViewPadding(R.id.widget_column, px(left), px(top), px(right), px(bottom))
    }

    private fun bar(context: Context, v: RemoteViews, fit: WidgetFit, mode: WidgetMode) {
        val controls = MediaControls.hasControls(mode)
        val pill = !controls && mode != WidgetMode.CLOSED && fit != WidgetFit.SMALL
        // On a narrow cell the title needs the room of "Anterior".
        transport(context, v, prev = controls && fit != WidgetFit.SMALL, next = controls)
        show(v, R.id.widget_pill_box, pill)
        if (pill) pill(v, "Abrir", mix = false, openApp(context, null))
        padding(context, v, if (mode == WidgetMode.RECENT) 124 else 112, 0, if (controls) 4 else 14, 0)
    }

    private fun panel(context: Context, v: RemoteViews, fit: WidgetFit, height: Int, mode: WidgetMode, s: State) {
        val b = box(WidgetSize.PANEL, fit)
        val small = fit == WidgetFit.SMALL
        val low = height in 1 until MediaControls.PANEL_LOW_DP
        val lowest = height in 1 until MediaControls.PANEL_LOWEST_DP
        val large = largeText(context)
        val controls = MediaControls.hasControls(mode)
        val closed = mode == WidgetMode.CLOSED
        val recent = mode == WidgetMode.RECENT
        val pill = recent || mode == WidgetMode.FIRST

        show(v, R.id.widget_eyebrow, recent)
        v.setInt(R.id.widget_title, "setMaxLines", if (low || large) 1 else 2)
        v.setInt(R.id.widget_subtitle, "setMaxLines", if (mode == WidgetMode.FIRST && !low) 2 else 1)
        show(v, R.id.widget_message, closed)
        if (closed) v.setTextViewText(R.id.widget_message, MediaControls.closedMessage(s.positionMs))
        show(v, R.id.widget_progress_row, controls && !lowest)
        show(v, R.id.widget_controls, controls)
        show(v, R.id.widget_pill_box, pill)
        padding(
            context, v,
            left = if (recent) b.left + (if (small) 12 else if (fit == WidgetFit.LARGE) 24 else if (fit == WidgetFit.TALL) 16 else 22) else b.left,
            top = if (closed) b.top + 4 else if (recent && !small) b.top + 2 else b.top,
            right = 14,
            bottom = if (controls && lowest) 52 else if (controls) b.bottom else if (pill) 60 else if (small) 12 else 18,
        )
        if (recent) {
            pill(v, "Mezclar Me gusta", mix = true, openApp(context, MediaControls.COMMAND_SHUFFLE_LIKES))
        } else if (pill) {
            pill(v, "Abrir spitifo", mix = false, openApp(context, null))
        }
        if (!controls) return

        val liked = s.liked == true
        show(v, R.id.widget_like, s.liked != null)
        v.setImageViewResource(R.id.widget_like, if (liked) R.drawable.ic_heart_fill else R.drawable.ic_heart)
        v.setContentDescription(R.id.widget_like, if (liked) "Quitar de Me gusta" else "Añadir a Me gusta")
        v.setOnClickPendingIntent(R.id.widget_like, PlaybackService.actionIntent(context, MediaControls.LIKE))

        // In the lowest cell these two would sit on the record.
        show(v, R.id.widget_shuffle_box, !lowest)
        show(v, R.id.widget_repeat_box, !lowest)
        show(v, R.id.widget_shuffle_on, s.shuffle)
        v.setContentDescription(R.id.widget_shuffle, if (s.shuffle) "Desactivar aleatorio" else "Activar aleatorio")
        v.setOnClickPendingIntent(R.id.widget_shuffle, PlaybackService.actionIntent(context, MediaControls.SHUFFLE))

        show(v, R.id.widget_repeat_on, s.repeat != "off")
        v.setImageViewResource(R.id.widget_repeat, if (s.repeat == "one") R.drawable.ic_repeat_one else R.drawable.ic_repeat)
        v.setContentDescription(R.id.widget_repeat, MediaControls.repeatLabel(s.repeat))
        v.setOnClickPendingIntent(R.id.widget_repeat, PlaybackService.actionIntent(context, MediaControls.REPEAT))

        transport(context, v, prev = true, next = true)
        progress(v, s)
    }

    /** The bar moves in steps; the elapsed time counts on its own. */
    private fun progress(v: RemoteViews, s: State) {
        val position = currentPosition(s)
        v.setInt(R.id.widget_progress, "setImageLevel", MediaControls.progressPermille(position, s.durationMs) * 10)
        val running = s.playing && !s.buffering
        v.setChronometer(R.id.widget_elapsed, SystemClock.elapsedRealtime() - position, null, running)
        // Stopped, the text goes after the clock: the launcher may apply this
        // again much later (dark mode, a restart) and the clock would count it.
        if (!running) v.setTextViewText(R.id.widget_elapsed, MediaControls.clock(position))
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

    private fun transport(context: Context, v: RemoteViews, prev: Boolean, next: Boolean) {
        show(v, R.id.widget_prev, prev)
        show(v, R.id.widget_next, next)
        if (prev) v.setOnClickPendingIntent(R.id.widget_prev, PlaybackService.actionIntent(context, "prev"))
        if (next) v.setOnClickPendingIntent(R.id.widget_next, PlaybackService.actionIntent(context, "next"))
    }

    private fun pill(v: RemoteViews, label: String, mix: Boolean, tap: PendingIntent) {
        v.setTextViewText(R.id.widget_pill_text, label)
        show(v, R.id.widget_pill_icon, mix)
        v.setOnClickPendingIntent(R.id.widget_pill, tap)
    }

    /**
     * Opens spitifo; [command] is what the page does once it is up. One request
     * code per command, or the extras would be shared by every PendingIntent of
     * MainActivity.
     */
    private fun openApp(context: Context, command: String?): PendingIntent {
        val intent = Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        if (command != null) intent.putExtra(MediaControls.EXTRA_COMMAND, command)
        val code = when (command) {
            MediaControls.COMMAND_PLAY -> 41
            MediaControls.COMMAND_SHUFFLE_LIKES -> 42
            MediaControls.COMMAND_REPLAY -> 43
            else -> 40
        }
        return PendingIntent.getActivity(
            context, code, intent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
    }

    // -------------------------------------------------------------- covers

    private fun artState(context: Context, s: State, mode: WidgetMode): Art {
        if (!s.hasTrack || s.artwork.isEmpty()) return Art.NONE
        if (artFor != s.artwork) {
            // A fresh process: the cover on disk is this song's or another's.
            val kept = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY_ART, null)
            if (kept == s.artwork) {
                art = decode(File(context.filesDir, ART_FILE).takeIf { it.isFile }?.readBytes())
                artFor = s.artwork
            } else {
                // With the app closed nobody is bringing it.
                return if (MediaControls.hasControls(mode)) Art.PENDING else Art.NONE
            }
        }
        return if (art != null) Art.READY else Art.NONE
    }

    private const val KEY_ART = "art"

    private fun takeArt(context: Context, artwork: String, source: Bitmap?) {
        val small = source?.let { WidgetDisc.square(WidgetDisc.withoutBars(it), MediaControls.DISC_PX) }
        art = small
        artFor = artwork
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
        val jpeg = small?.let { jpeg(it, 90) }
        if (jpeg != null) {
            // The name goes away first: half a file must not pass as this cover.
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().remove(KEY_ART).commit()
            File(context.filesDir, ART_FILE).writeBytes(jpeg)
            prefs.putString(KEY_ART, artwork).apply()
        } else {
            prefs.remove(KEY_ART).apply()
        }
        state?.let { if (it.artwork == artwork) keepRecentArt(context, it.id) }
    }

    private fun dropArt(context: Context) {
        art = null
        artFor = null
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().remove(KEY_ART).apply()
        File(context.filesDir, ART_FILE).delete()
    }

    /** The small copy for "Nada sonando", once the song has sounded. */
    private fun keepRecentArt(context: Context, id: String) {
        val s = state ?: return
        val cover = art ?: return
        if (s.id != id || artFor != s.artwork || recents(context).list().firstOrNull()?.id != id) return
        val small = WidgetDisc.square(cover, RECENT_ART_PX)
        val bytes = jpeg(small, 82)?.takeIf { it.size <= RecentSongs.MAX_ART } ?: jpeg(small, 60) ?: return
        recents(context).putArt(id, bytes)
    }

    private fun recentArt(context: Context, id: String): Bitmap? = decode(recents(context).art(id))

    private fun decode(bytes: ByteArray?): Bitmap? =
        bytes?.let { BitmapFactory.decodeByteArray(it, 0, it.size) }

    private fun jpeg(bitmap: Bitmap, quality: Int): ByteArray? {
        val out = ByteArrayOutputStream()
        return if (bitmap.compress(Bitmap.CompressFormat.JPEG, quality, out)) out.toByteArray() else null
    }

    // ---------------------------------------------------------- persistence

    private fun save(context: Context, s: State) {
        val o = JSONObject()
            .put("id", s.id)
            .put("title", s.title)
            .put("artist", s.artist)
            .put("artwork", s.artwork)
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
                id = o.optString("id", ""),
                title = o.optString("title", ""),
                artist = o.optString("artist", ""),
                artwork = o.optString("artwork", ""),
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
}
