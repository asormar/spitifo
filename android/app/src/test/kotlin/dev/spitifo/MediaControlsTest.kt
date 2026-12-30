package dev.spitifo

import dev.spitifo.MediaControls.Icon
import dev.spitifo.MediaControls.Art
import dev.spitifo.MediaControls.Disc
import dev.spitifo.MediaControls.HubAction
import dev.spitifo.MediaControls.WidgetFit
import dev.spitifo.MediaControls.WidgetMode
import dev.spitifo.MediaControls.WidgetSize
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MediaControlsTest {

    @Test
    fun likeComesFirstAndShuffleSecond() {
        val actions = MediaControls.customActions(liked = false, shuffle = false)
        assertEquals(listOf("like", "shuffle"), actions.map { it.action })
        assertEquals("Añadir a Me gusta", actions[0].label)
        assertEquals(Icon.HEART, actions[0].icon)
        assertEquals("Activar aleatorio", actions[1].label)
        assertEquals(Icon.SHUFFLE, actions[1].icon)
    }

    @Test
    fun labelsAndIconsFollowTheState() {
        val actions = MediaControls.customActions(liked = true, shuffle = true)
        assertEquals("Quitar de Me gusta", actions[0].label)
        assertEquals(Icon.HEART_FILL, actions[0].icon)
        assertEquals("Desactivar aleatorio", actions[1].label)
        assertEquals(Icon.SHUFFLE_ON, actions[1].icon)
    }

    @Test
    fun aTrackThatCannotBeSavedHasNoHeart() {
        val actions = MediaControls.customActions(liked = null, shuffle = false)
        assertEquals(listOf("shuffle"), actions.map { it.action })
    }

    @Test
    fun theBarOnlyMovesWhilePlaying() {
        assertEquals(1f, MediaControls.playbackSpeed(playing = true, buffering = false))
        assertEquals(0f, MediaControls.playbackSpeed(playing = true, buffering = true))
        assertEquals(0f, MediaControls.playbackSpeed(playing = false, buffering = false))
        assertEquals(0f, MediaControls.playbackSpeed(playing = false, buffering = true))
    }

    @Test
    fun repeatModesAreValidated() {
        assertEquals("all", MediaControls.repeatMode("all"))
        assertEquals("one", MediaControls.repeatMode("one"))
        assertEquals("off", MediaControls.repeatMode("loop"))
        assertEquals("off", MediaControls.repeatMode(null))
        assertEquals("Repetir: esta canción", MediaControls.repeatLabel("one"))
    }

    @Test
    fun itunesArtworkAsksForALargerSize() {
        assertEquals(
            "https://is1-ssl.mzstatic.com/image/thumb/Music/v4/ab/cd/x.jpg/1000x1000bb.jpg",
            MediaControls.artworkUrl("https://is1-ssl.mzstatic.com/image/thumb/Music/v4/ab/cd/x.jpg/100x100bb.jpg"),
        )
        assertEquals(
            "https://a1.mzstatic.com/us/r30/x/600x600.png",
            MediaControls.artworkUrl("https://a1.mzstatic.com/us/r30/x/60x60.png", 600),
        )
    }

    @Test
    fun otherArtworkIsLeftAlone() {
        val urls = listOf(
            "/api/art?key=a.jpg",
            "https://i.ytimg.com/vi/x/100x100bb.jpg",
            "https://evilmzstatic.com/x/100x100bb.jpg",
            "https://mzstatic.com.evil.net/x/100x100bb.jpg",
            "http://is1.mzstatic.com/x/100x100bb.jpg",
            "https://is1.mzstatic.com/x/100x100bb.jpg?x=1",
            "https://is1.mzstatic.com/x/cover.jpg",
            "https://is1.mzstatic.com/x/1200x1200bb.jpg",
            "",
        )
        for (u in urls) assertEquals(u, MediaControls.artworkUrl(u))
    }

    private fun mode(
        hasTrack: Boolean = true, playing: Boolean = false, buffering: Boolean = false,
        alive: Boolean = true, hasRecent: Boolean = true,
    ) = MediaControls.widgetMode(hasTrack, playing, buffering, alive, hasRecent)

    @Test
    fun widgetModes() {
        assertEquals(WidgetMode.PLAYING, mode(playing = true))
        assertEquals(WidgetMode.PAUSED, mode())
        assertEquals(WidgetMode.LOADING, mode(buffering = true))
        assertEquals(WidgetMode.LOADING, mode(playing = true, buffering = true))
        assertEquals(WidgetMode.CLOSED, mode(playing = true, alive = false))
        assertEquals(WidgetMode.CLOSED, mode(alive = false, hasRecent = false))
        // Nothing loaded: the last song, or the very first time.
        for (alive in listOf(true, false)) {
            assertEquals(WidgetMode.RECENT, mode(hasTrack = false, alive = alive))
            assertEquals(WidgetMode.FIRST, mode(hasTrack = false, alive = alive, hasRecent = false))
        }
    }

    @Test
    fun blackBarsOfAYouTubeCover() {
        fun bar(w: Int, h: Int, dark: (Int) -> Boolean) =
            MediaControls.blackBar(w, h) { _, y -> if (dark(y)) 0xFF020202.toInt() else 0xFFB04020.toInt() }
        assertEquals(45, bar(480, 360) { it < 45 || it >= 315 })
        // A real 4:3 picture, a bar on one side only, and other shapes.
        assertEquals(0, bar(480, 360) { false })
        assertEquals(0, bar(480, 360) { it < 45 })
        assertEquals(0, bar(1000, 1000) { it < 125 || it >= 875 })
        assertEquals(0, bar(320, 180) { it < 22 || it >= 158 })
    }

    @Test
    fun theRecordFollowsTheState() {
        fun disc(mode: WidgetMode, art: Art = Art.READY) = MediaControls.widgetLook(mode, art).disc
        assertEquals(Disc.SPIN, disc(WidgetMode.PLAYING))
        assertEquals(Disc.SPIN, disc(WidgetMode.LOADING))
        assertEquals(Disc.STILL, disc(WidgetMode.PAUSED))
        // Closed too: the cover never leaves the record.
        assertEquals(Disc.STILL, disc(WidgetMode.CLOSED))
        assertEquals(Disc.STILL, disc(WidgetMode.CLOSED, Art.NONE))
        assertEquals(Disc.STACK, disc(WidgetMode.RECENT, Art.NONE))
        assertEquals(Disc.FIRST, disc(WidgetMode.FIRST, Art.NONE))
    }

    @Test
    fun whileTheCoverIsComingTheVinylIsBlackAndGrey() {
        for (mode in listOf(WidgetMode.PLAYING, WidgetMode.LOADING, WidgetMode.PAUSED)) {
            val look = MediaControls.widgetLook(mode, Art.PENDING)
            assertEquals(Disc.BLANK, look.disc)
            assertFalse(look.coloured || look.waves)
        }
        // A song without a cover does not wait: its title gives the colour.
        assertTrue(MediaControls.widgetLook(WidgetMode.PLAYING, Art.NONE).coloured)
    }

    @Test
    fun onlyASoundingWidgetHasWavesAndFullColour() {
        for (mode in WidgetMode.values()) {
            val look = MediaControls.widgetLook(mode, Art.READY)
            val sounding = mode == WidgetMode.PLAYING || mode == WidgetMode.LOADING
            assertEquals(mode.name, sounding, look.waves)
            assertEquals(mode.name, sounding, !look.quiet)
        }
    }

    @Test
    fun thePinkButtonAlwaysDoesSomething() {
        fun hub(mode: WidgetMode) = MediaControls.widgetHub(mode).let { it.label to it.action }
        assertEquals("Pausar" to HubAction.PAUSE, hub(WidgetMode.PLAYING))
        assertEquals("Cargando. Pausar" to HubAction.PAUSE, hub(WidgetMode.LOADING))
        assertEquals("Reproducir" to HubAction.PLAY, hub(WidgetMode.PAUSED))
        assertEquals("Abrir spitifo y seguir" to HubAction.OPEN_AND_PLAY, hub(WidgetMode.CLOSED))
        assertEquals("Volver a escuchar" to HubAction.OPEN_AND_REPLAY, hub(WidgetMode.RECENT))
        assertEquals("Abrir spitifo" to HubAction.OPEN, hub(WidgetMode.FIRST))
        // Without a page behind, nothing that needs it is offered.
        for (mode in listOf(WidgetMode.CLOSED, WidgetMode.RECENT, WidgetMode.FIRST)) {
            assertFalse(MediaControls.hasControls(mode))
        }
    }

    @Test
    fun widgetTexts() {
        fun second(mode: WidgetMode, size: WidgetSize) = MediaControls.widgetSubtitle(mode, size, "Los Vientos")
        assertEquals("Los Vientos", second(WidgetMode.PAUSED, WidgetSize.BAR))
        assertEquals("Cargando…", second(WidgetMode.LOADING, WidgetSize.PANEL))
        assertEquals("Los Vientos", second(WidgetMode.CLOSED, WidgetSize.PANEL))
        assertEquals("Toca para seguir", second(WidgetMode.CLOSED, WidgetSize.SQUARE))
        assertEquals("Vuelve a escucharla", second(WidgetMode.RECENT, WidgetSize.BAR))
        assertEquals("Tomará sus colores", second(WidgetMode.FIRST, WidgetSize.BAR))
        assertEquals("Elige tu primera canción", MediaControls.widgetTitle(WidgetMode.FIRST, WidgetSize.PANEL, ""))
        assertEquals("Tema", MediaControls.widgetTitle(WidgetMode.RECENT, WidgetSize.PANEL, "Tema"))
        assertEquals("Tema, Ella. Abrir spitifo", MediaControls.widgetDescription(WidgetMode.PLAYING, "Tema", "Ella"))
        assertEquals("Tema. Abrir spitifo y seguir", MediaControls.widgetDescription(WidgetMode.CLOSED, "Tema", ""))
        assertEquals(
            "Toca para seguir escuchando en 1:24.",
            MediaControls.closedMessage(84_900),
        )
    }

    @Test
    fun theDiscNeverPassesTheSystemsBitmapLimit() {
        for ((w, h) in listOf(240 to 320, 320 to 480, 480 to 800, 720 to 1600, 1080 to 2220, 1440 to 3120)) {
            val limit = MediaControls.bitmapLimit(w, h)
            val side = MediaControls.discSide(limit)
            val widest = side.toLong() * (side * 208 / 184 + 1) * 4
            assertTrue("$w×$h: $widest of $limit", widest <= limit / 2 + 4L * side)
        }
        assertEquals(460, MediaControls.discSide(MediaControls.bitmapLimit(720, 1600)))
    }

    @Test
    fun theWidgetAdaptsToItsCell() {
        assertEquals(WidgetFit.REGULAR, MediaControls.widgetFit(WidgetSize.PANEL, 336, 172))
        assertEquals(WidgetFit.SMALL, MediaControls.widgetFit(WidgetSize.PANEL, 290, 146))
        assertEquals(WidgetFit.LARGE, MediaControls.widgetFit(WidgetSize.PANEL, 372, 206))
        assertEquals(WidgetFit.REGULAR, MediaControls.widgetFit(WidgetSize.SQUARE, 162, 162))
        assertEquals(WidgetFit.SMALL, MediaControls.widgetFit(WidgetSize.SQUARE, 110, 110))
        // Five columns on a Pixel: narrow and tall.
        assertEquals(WidgetFit.TALL, MediaControls.widgetFit(WidgetSize.SQUARE, 131, 220))
        assertEquals(WidgetFit.TALL, MediaControls.widgetFit(WidgetSize.PANEL, 277, 220))
        assertEquals(WidgetFit.LARGE, MediaControls.widgetFit(WidgetSize.PANEL, 350, 220))
        assertEquals(WidgetFit.SMALL, MediaControls.widgetFit(WidgetSize.BAR, 250, 60))
        // A launcher that says nothing.
        assertEquals(WidgetFit.REGULAR, MediaControls.widgetFit(WidgetSize.PANEL, 0, 0))
    }

    @Test
    fun pausedPositionIsKeptAndPlayingPositionIsProjected() {
        assertEquals(
            "1:30",
            MediaControls.clock(
                MediaControls.currentPosition(
                    positionMs = 90_000,
                    reportedAt = 1_000,
                    now = 6_000,
                    playing = false,
                    buffering = false,
                    durationMs = 180_000,
                ),
            ),
        )
        assertEquals(
            97_000,
            MediaControls.currentPosition(
                positionMs = 90_000,
                reportedAt = 1_000,
                now = 8_000,
                playing = true,
                buffering = false,
                durationMs = 180_000,
            ),
        )
        // A buffering track stands still, and the end clamps to the duration.
        assertEquals(
            90_000,
            MediaControls.currentPosition(90_000, 1_000, 8_000, playing = true, buffering = true, 180_000),
        )
        assertEquals(
            180_000,
            MediaControls.currentPosition(179_000, 1_000, 8_000, playing = true, buffering = false, 180_000),
        )
    }

    @Test
    fun aSeekWhilePausedChangesTheWidgetSignature() {
        fun fingerprint(playing: Boolean, positionMs: Long) = MediaControls.widgetFingerprint(
            title = "Tema",
            artist = "Artista",
            playing = playing,
            buffering = false,
            positionMs = positionMs,
            durationMs = 180_000,
            liked = false,
            shuffle = false,
            repeat = "off",
        )
        // Paused: jumping from 0:30 to 2:00 must repaint now.
        assertTrue(fingerprint(playing = false, positionMs = 30_000) != fingerprint(playing = false, positionMs = 120_000))
        // Playing: the bar is interpolated between ticks; position alone waits.
        assertEquals(fingerprint(playing = true, positionMs = 30_000), fingerprint(playing = true, positionMs = 35_000))
        // Any other field still changes the signature.
        assertTrue(fingerprint(playing = true, positionMs = 30_000) != fingerprint(playing = false, positionMs = 30_000))
    }

    @Test
    fun aReplayedWidgetLaunchDoesNotRunAgain() {
        assertEquals("shuffle-likes", MediaControls.widgetCommand("shuffle-likes", replayed = false, fromHistory = false))
        assertEquals("play", MediaControls.widgetCommand("play", replayed = false, fromHistory = false))
        assertNull(MediaControls.widgetCommand("shuffle-likes", replayed = true, fromHistory = false))
        assertNull(MediaControls.widgetCommand("play", replayed = false, fromHistory = true))
        assertNull(MediaControls.widgetCommand("play", replayed = true, fromHistory = true))
        assertNull(MediaControls.widgetCommand("next", replayed = false, fromHistory = false))
        assertNull(MediaControls.widgetCommand(null, replayed = false, fromHistory = false))
    }

    @Test
    fun clockAndProgress() {
        assertEquals("0:00", MediaControls.clock(-5))
        assertEquals("3:47", MediaControls.clock(227_000))
        assertEquals("1:02:03", MediaControls.clock(3_723_000))
        assertEquals(0, MediaControls.progressPermille(10, 0))
        assertEquals(500, MediaControls.progressPermille(100, 200))
        assertEquals(1000, MediaControls.progressPermille(300, 200))
    }

    @Test
    fun widgetRepaintsAreThrottledForPositionOnly() {
        assertTrue(MediaControls.widgetDue(signatureChanged = true, sounding = false, sinceLastMs = 0))
        assertFalse(MediaControls.widgetDue(signatureChanged = false, sounding = true, sinceLastMs = 14_999))
        assertTrue(MediaControls.widgetDue(signatureChanged = false, sounding = true, sinceLastMs = 15_000))
        // Paused, time passing is not news.
        assertFalse(MediaControls.widgetDue(signatureChanged = false, sounding = false, sinceLastMs = 60_000))
    }

    @Test
    fun onlyKnownLaunchCommandsPass() {
        assertEquals("play", MediaControls.launchCommand("play"))
        assertEquals("shuffle-likes", MediaControls.launchCommand("shuffle-likes"))
        assertEquals("replay", MediaControls.launchCommand("replay"))
        assertNull(MediaControls.launchCommand("next"))
        assertNull(MediaControls.launchCommand(null))
    }
}
