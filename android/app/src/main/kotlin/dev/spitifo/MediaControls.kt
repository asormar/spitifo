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

    // ------------------------------------------------------------- widgets

    enum class WidgetMode { PLAYING, PAUSED, EMPTY, CLOSED }

    /**
     * What a widget shows. With the service gone (Android killed the app, or
     * the user closed it) the last track stays on screen as CLOSED: only play
     * remains and it reopens the app.
     */
    fun widgetMode(hasTrack: Boolean, playing: Boolean, buffering: Boolean, alive: Boolean): WidgetMode =
        when {
            !hasTrack -> WidgetMode.EMPTY
            !alive -> WidgetMode.CLOSED
            playing || buffering -> WidgetMode.PLAYING
            else -> WidgetMode.PAUSED
        }

    /** What each control of the widget does, so the view code only binds. */
    data class WidgetControls(
        val showTransport: Boolean,
        val showToggles: Boolean,
        val playOpensApp: Boolean,
        val playLabel: String,
        val showPause: Boolean,
    )

    fun widgetControls(mode: WidgetMode): WidgetControls = when (mode) {
        WidgetMode.PLAYING -> WidgetControls(true, true, false, "Pausar", true)
        WidgetMode.PAUSED -> WidgetControls(true, true, false, "Reproducir", false)
        WidgetMode.CLOSED -> WidgetControls(false, false, true, "Abrir spitifo y seguir", false)
        WidgetMode.EMPTY -> WidgetControls(false, false, true, "Abrir spitifo", false)
    }

    /** Second line: the artist, or the hint to continue once the app is gone. */
    fun widgetSubtitle(mode: WidgetMode, artist: String, compact: Boolean): String = when (mode) {
        WidgetMode.CLOSED -> if (compact) "Toca para seguir" else "Toca reproducir para seguir"
        WidgetMode.EMPTY -> "Elige algo para escuchar"
        else -> artist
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
     * Whether a snapshot is worth repainting the widgets for: anything but the
     * position changes now, a position-only change waits for the next tick.
     */
    fun widgetDue(signatureChanged: Boolean, sinceLastMs: Long): Boolean =
        signatureChanged || sinceLastMs >= WIDGET_TICK_MS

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
        hasArtwork: Boolean,
    ): String = listOf(
        title,
        artist,
        playing,
        buffering,
        durationMs,
        liked,
        shuffle,
        repeat,
        hasArtwork,
        if (playing) "" else positionMs,
    ).joinToString("\u0000")

    // ------------------------------------------------------ launch commands

    /** Commands a widget may leave for the page when it has to open the app. */
    const val COMMAND_PLAY = "play"
    const val COMMAND_SHUFFLE_LIKES = "shuffle-likes"

    /** Intent extra of MainActivity that carries one of those commands. */
    const val EXTRA_COMMAND = "dev.spitifo.widget.command"

    fun launchCommand(raw: String?): String? = when (raw) {
        COMMAND_PLAY, COMMAND_SHUFFLE_LIKES -> raw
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
