package dev.spitifo

import java.util.Locale

/**
 * The decisions behind the lock screen player and the home screen widgets,
 * kept free of Android so they run as plain JVM tests (like [UpdateChecks]).
 * [PlaybackService] and [PlayerWidgets] only turn these answers into a
 * PlaybackState, a notification or RemoteViews.
 */
object MediaControls {

    /** Actions the page understands on its `spitifo-media` event. */
    const val LIKE = "like"
    const val SHUFFLE = "shuffle"
    const val REPEAT = "repeat"

    /** One of the two custom slots of the system media player, in order. */
    data class CustomAction(val action: String, val label: String, val icon: Icon)

    enum class Icon { HEART, HEART_FILL, SHUFFLE, SHUFFLE_ON }

    /**
     * Me gusta first, Aleatorio second (D1-D3). [liked] is null when the track
     * cannot be saved (a 30 s preview): then the heart slot is left out rather
     * than offering a button that does nothing.
     */
    fun customActions(liked: Boolean?, shuffle: Boolean): List<CustomAction> {
        val out = ArrayList<CustomAction>(2)
        if (liked != null) {
            out += if (liked) {
                CustomAction(LIKE, "Quitar de Me gusta", Icon.HEART_FILL)
            } else {
                CustomAction(LIKE, "Añadir a Me gusta", Icon.HEART)
            }
        }
        out += if (shuffle) {
            CustomAction(SHUFFLE, "Desactivar aleatorio", Icon.SHUFFLE_ON)
        } else {
            CustomAction(SHUFFLE, "Activar aleatorio", Icon.SHUFFLE)
        }
        return out
    }

    /**
     * The system moves the seek bar on its own at this speed from the last
     * reported position. Anything but actual playback must stand still, or the
     * bar runs ahead while a track buffers or sits paused.
     */
    fun playbackSpeed(playing: Boolean, buffering: Boolean): Float =
        if (playing && !buffering) 1f else 0f

    fun repeatMode(raw: String?): String = when (raw) {
        "all", "one" -> raw
        else -> "off"
    }

    fun repeatLabel(mode: String): String = when (mode) {
        "all" -> "Repetir: toda la cola"
        "one" -> "Repetir: esta canción"
        else -> "Repetir: desactivado"
    }

    // ------------------------------------------------------------- artwork

    private val MZSTATIC_SIZE = Regex("""^(\d{2,4})x(\d{2,4})([a-z]{0,4})\.(jpg|jpeg|png|webp)$""")

    /**
     * iTunes artwork (`*.mzstatic.com/.../100x100bb.jpg`) names its size in
     * the last path segment; the same path serves any size. Asks for
     * [size]×[size] when it is larger than what the URL already asks for.
     * Anything else (another host, a query, an unexpected file name) is
     * returned untouched.
     */
    fun artworkUrl(url: String, size: Int = 1000): String {
        if (!url.startsWith("https://")) return url
        val rest = url.removePrefix("https://")
        val slash = rest.indexOf('/')
        if (slash <= 0) return url
        val host = rest.substring(0, slash).lowercase()
        if (host != "mzstatic.com" && !host.endsWith(".mzstatic.com")) return url
        if (url.contains('?') || url.contains('#')) return url
        val cut = url.lastIndexOf('/')
        val name = url.substring(cut + 1)
        val m = MZSTATIC_SIZE.matchEntire(name) ?: return url
        val w = m.groupValues[1].toInt()
        val h = m.groupValues[2].toInt()
        if (w >= size && h >= size) return url
        val suffix = m.groupValues[3]
        val ext = m.groupValues[4]
        return url.substring(0, cut + 1) + "${size}x$size$suffix.$ext"
    }

    /**
     * Height of the black bar above and below a 16:9 picture that comes in a
     * 4:3 frame, as YouTube's hqdefault does (45 of its 360 px); 0 when the
     * picture has another shape or something is drawn there.
     */
    fun blackBar(width: Int, height: Int, pixel: (x: Int, y: Int) -> Int): Int {
        if (height < 16 || width * 3 != height * 4) return 0
        val bar = height / 8
        for (row in 0 until 4) {
            // The row next to the picture is left out: JPEG blurs it.
            val y = (bar - 2) * row / 3
            for (column in 0 until 32) {
                val x = (width - 1) * column / 31
                for (line in intArrayOf(y, height - 1 - y)) {
                    val p = pixel(x, line)
                    if (maxOf(p shr 16 and 255, p shr 8 and 255, p and 255) > BLACK_MAX) return 0
                }
            }
        }
        return bar
    }

    private const val BLACK_MAX = 24

    // ------------------------------------------------------------- widgets

    enum class WidgetMode { PLAYING, PAUSED, LOADING, RECENT, FIRST, CLOSED }

    /**
     * What a widget shows. With the service gone (Android killed the app, or
     * the user closed it) the last track stays on screen as CLOSED: only play
     * remains and it reopens the app. With no track at all it offers the last
     * song ([hasRecent]), or invites to pick the first one ever.
     */
    fun widgetMode(
        hasTrack: Boolean, playing: Boolean, buffering: Boolean, alive: Boolean, hasRecent: Boolean,
    ): WidgetMode = when {
        !hasTrack -> if (hasRecent) WidgetMode.RECENT else WidgetMode.FIRST
        !alive -> WidgetMode.CLOSED
        buffering -> WidgetMode.LOADING
        playing -> WidgetMode.PLAYING
        else -> WidgetMode.PAUSED
    }

    /** The cover of the song on screen: here, still coming, or it has none. */
    enum class Art { READY, PENDING, NONE }

    /** How the record is drawn (WidgetDisc). STACK is the only wider one. */
    enum class Disc { SPIN, STILL, BLANK, FIRST, STACK }

    /** Where the colour comes from; [quiet] turns it down, [waves] rings it. */
    data class WidgetLook(val disc: Disc, val coloured: Boolean, val quiet: Boolean, val waves: Boolean)

    /**
     * The record and its colour. While the cover is on its way the vinyl stays
     * black on grey: never the previous song's cover, never a wrong colour.
     */
    fun widgetLook(mode: WidgetMode, art: Art): WidgetLook = when {
        mode == WidgetMode.FIRST -> WidgetLook(Disc.FIRST, coloured = false, quiet = true, waves = false)
        mode == WidgetMode.RECENT -> WidgetLook(Disc.STACK, coloured = true, quiet = true, waves = false)
        mode == WidgetMode.CLOSED -> WidgetLook(Disc.STILL, coloured = true, quiet = true, waves = false)
        art == Art.PENDING -> WidgetLook(Disc.BLANK, coloured = false, quiet = true, waves = false)
        mode == WidgetMode.PAUSED -> WidgetLook(Disc.STILL, coloured = true, quiet = true, waves = false)
        else -> WidgetLook(Disc.SPIN, coloured = true, quiet = false, waves = true)
    }

    enum class Hub { PLAY, PAUSE, DOTS }

    /** What the pink button does. */
    enum class HubAction { PLAY, PAUSE, OPEN, OPEN_AND_PLAY, OPEN_AND_REPLAY }

    data class WidgetHub(val icon: Hub, val label: String, val action: HubAction)

    fun widgetHub(mode: WidgetMode): WidgetHub = when (mode) {
        WidgetMode.PLAYING -> WidgetHub(Hub.PAUSE, "Pausar", HubAction.PAUSE)
        WidgetMode.LOADING -> WidgetHub(Hub.DOTS, "Cargando. Pausar", HubAction.PAUSE)
        WidgetMode.PAUSED -> WidgetHub(Hub.PLAY, "Reproducir", HubAction.PLAY)
        WidgetMode.CLOSED -> WidgetHub(Hub.PLAY, "Abrir spitifo y seguir", HubAction.OPEN_AND_PLAY)
        WidgetMode.RECENT -> WidgetHub(Hub.PLAY, "Volver a escuchar", HubAction.OPEN_AND_REPLAY)
        WidgetMode.FIRST -> WidgetHub(Hub.PLAY, "Abrir spitifo", HubAction.OPEN)
    }

    /** Previous, next, progress and toggles need a page that answers. */
    fun hasControls(mode: WidgetMode): Boolean =
        mode == WidgetMode.PLAYING || mode == WidgetMode.PAUSED || mode == WidgetMode.LOADING

    enum class WidgetSize { BAR, SQUARE, PANEL }

    fun widgetTitle(mode: WidgetMode, size: WidgetSize, title: String): String = when {
        mode != WidgetMode.FIRST -> title
        size == WidgetSize.PANEL -> "Elige tu primera canción"
        size == WidgetSize.BAR -> "Elige una canción"
        else -> "Elige música"
    }

    /** Second line: the artist, or what a tap does when nothing plays. */
    fun widgetSubtitle(mode: WidgetMode, size: WidgetSize, artist: String): String {
        val panel = size == WidgetSize.PANEL
        return when (mode) {
            WidgetMode.LOADING -> "Cargando…"
            WidgetMode.CLOSED -> if (panel) artist else "Toca para seguir"
            WidgetMode.RECENT -> if (panel) artist else "Vuelve a escucharla"
            WidgetMode.FIRST -> when (size) {
                WidgetSize.PANEL -> "El widget tomará sus colores."
                WidgetSize.BAR -> "Tomará sus colores"
                WidgetSize.SQUARE -> "Toca para abrir"
            }
            else -> artist
        }
    }

    /** What TalkBack reads for the widget itself, which opens the app. */
    fun widgetDescription(mode: WidgetMode, title: String, artist: String): String {
        val song = listOf(title, artist).filter { it.isNotEmpty() }.joinToString(", ")
        return when (mode) {
            WidgetMode.FIRST -> "Abrir spitifo"
            WidgetMode.CLOSED -> "$song. Abrir spitifo y seguir"
            WidgetMode.RECENT -> "Lo último que escuchaste: $song. Abrir spitifo"
            else -> "$song. Abrir spitifo"
        }
    }

    /** The disc's side in pixels; its cover is kept at the same size. */
    const val DISC_PX = 460

    /**
     * Android refuses an update whose bitmaps weigh more than 1.5 screens. The
     * disc stays under half of that: always 460 px but on a tiny screen.
     */
    fun bitmapLimit(screenWidth: Int, screenHeight: Int): Long = 6L * screenWidth * screenHeight

    fun discSide(limitBytes: Long): Int {
        // The stack is 208 units wide for 184 of height.
        val most = kotlin.math.sqrt(limitBytes / 2.0 / 4.0 * 184 / 208)
        return most.toInt().coerceIn(1, DISC_PX)
    }

    /**
     * A 4x2 cell under this height has no room for a second line of title nor,
     * in the lowest ones, for the progress bar.
     */
    const val PANEL_LOW_DP = 164
    const val PANEL_LOWEST_DP = 138

    /** Below or above the usual cell, the disc and the text change size. */
    enum class WidgetFit { SMALL, TALL, REGULAR, LARGE }

    /** Sizes in dp; 0 when the launcher does not say. */
    fun widgetFit(size: WidgetSize, widthDp: Int, heightDp: Int): WidgetFit = when {
        widthDp <= 0 || heightDp <= 0 -> WidgetFit.REGULAR
        size == WidgetSize.BAR -> if (widthDp < 290) WidgetFit.SMALL else WidgetFit.REGULAR
        size == WidgetSize.SQUARE -> when {
            widthDp < 120 || heightDp < 150 -> WidgetFit.SMALL
            heightDp >= 196 -> if (widthDp >= 165) WidgetFit.LARGE else WidgetFit.TALL
            else -> WidgetFit.REGULAR
        }
        heightDp < PANEL_LOW_DP -> WidgetFit.SMALL
        // Five columns on a Pixel: four of them are narrow, two rows are tall.
        widthDp < 300 -> if (heightDp >= 196) WidgetFit.TALL else WidgetFit.SMALL
        widthDp >= 345 && heightDp >= 196 -> WidgetFit.LARGE
        else -> WidgetFit.REGULAR
    }

    /**
     * The closed state does not know why the process went away (the system, the
     * user swiping the task, an update), so the text does not blame anyone.
     */
    fun closedMessage(positionMs: Long): String =
        "Toca para seguir escuchando en ${clock(positionMs)}."

    /** m:ss, or h:mm:ss past an hour. Negative values count as zero. */
    fun clock(ms: Long): String {
        val total = (ms.coerceAtLeast(0) / 1000)
        val h = total / 3600
        val m = (total % 3600) / 60
        val s = total % 60
        return if (h > 0) String.format(Locale.ROOT, "%d:%02d:%02d", h, m, s)
        else String.format(Locale.ROOT, "%d:%02d", m, s)
    }

    /** Progress in thousandths for the widget's ProgressBar. */
    fun progressPermille(positionMs: Long, durationMs: Long): Int {
        if (durationMs <= 0) return 0
        return ((positionMs.coerceIn(0, durationMs) * 1000) / durationMs).toInt()
    }

    /**
     * The position at [now] (elapsedRealtime) for a snapshot: the last reported
     * second plus the time elapsed while it was actually playing. Paused or
     * buffering, the position stands still.
     */
    fun currentPosition(
        positionMs: Long,
        reportedAt: Long,
        now: Long,
        playing: Boolean,
        buffering: Boolean,
        durationMs: Long,
    ): Long {
        if (!playing || buffering || reportedAt <= 0) return positionMs
        val pos = positionMs + (now - reportedAt).coerceAtLeast(0)
        return if (durationMs > 0) pos.coerceAtMost(durationMs) else pos
    }

    /** The bar moves in steps: at most once every 15 s while only time passes. */
    const val WIDGET_TICK_MS = 15_000L

    /**
     * Whether a snapshot is worth telling the widgets: anything but the position
     * goes now, a position-only change waits for the next tick, and only while
     * the song actually sounds.
     */
    fun widgetDue(signatureChanged: Boolean, sounding: Boolean, sinceLastMs: Long): Boolean =
        signatureChanged || (sounding && sinceLastMs >= WIDGET_TICK_MS)

    /**
     * The snapshot fields a widget repaint depends on. While playing the bar is
     * interpolated between repaints, so the position is left out (the 15 s tick
     * is enough); paused, a seek changes nothing else and must show at once.
     */
    fun widgetFingerprint(
        title: String,
        artist: String,
        playing: Boolean,
        buffering: Boolean,
        positionMs: Long,
        durationMs: Long,
        liked: Boolean?,
        shuffle: Boolean,
        repeat: String,
    ): String = listOf(
        title,
        artist,
        playing,
        buffering,
        durationMs,
        liked,
        shuffle,
        repeat,
        if (playing) "" else positionMs,
    ).joinToString("\u0000")

    // ------------------------------------------------------ launch commands

    /** Commands a widget may leave for the page when it has to open the app. */
    const val COMMAND_PLAY = "play"
    const val COMMAND_SHUFFLE_LIKES = "shuffle-likes"
    /** Puts the last song on again (frontend/src/player/androidRecent.js). */
    const val COMMAND_REPLAY = "replay"

    /** Intent extra of MainActivity that carries one of those commands. */
    const val EXTRA_COMMAND = "dev.spitifo.widget.command"

    fun launchCommand(raw: String?): String? = when (raw) {
        COMMAND_PLAY, COMMAND_SHUFFLE_LIKES, COMMAND_REPLAY -> raw
        else -> null
    }

    /**
     * The command a widget launch may still run. [replayed] is an Activity
     * recreated from saved state (a rotation, or the system restoring the task
     * after a process death) and [fromHistory] is a launch from Recents: both
     * are the system replaying the old intent, not a new tap.
     */
    fun widgetCommand(raw: String?, replayed: Boolean, fromHistory: Boolean): String? {
        if (replayed || fromHistory) return null
        return launchCommand(raw)
    }
}
