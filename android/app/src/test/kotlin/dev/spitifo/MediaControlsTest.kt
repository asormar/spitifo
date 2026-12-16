package dev.spitifo

import dev.spitifo.MediaControls.Icon
import dev.spitifo.MediaControls.WidgetMode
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

    @Test
    fun widgetModes() {
        assertEquals(WidgetMode.EMPTY, MediaControls.widgetMode(false, true, false, true))
        assertEquals(WidgetMode.EMPTY, MediaControls.widgetMode(false, false, false, false))
        assertEquals(WidgetMode.CLOSED, MediaControls.widgetMode(true, true, false, false))
        assertEquals(WidgetMode.PLAYING, MediaControls.widgetMode(true, true, false, true))
        assertEquals(WidgetMode.PLAYING, MediaControls.widgetMode(true, false, true, true))
        assertEquals(WidgetMode.PAUSED, MediaControls.widgetMode(true, false, false, true))
    }

    @Test
    fun closedWidgetOnlyKeepsPlayAndItOpensTheApp() {
        val closed = MediaControls.widgetControls(WidgetMode.CLOSED)
        assertFalse(closed.showTransport)
        assertFalse(closed.showToggles)
        assertTrue(closed.playOpensApp)
        assertEquals("Abrir spitifo y seguir", closed.playLabel)

        val playing = MediaControls.widgetControls(WidgetMode.PLAYING)
        assertTrue(playing.showTransport && playing.showToggles && playing.showPause)
        assertFalse(playing.playOpensApp)
        assertFalse(MediaControls.widgetControls(WidgetMode.PAUSED).showPause)
    }

    @Test
    fun widgetTexts() {
        assertEquals("Los Vientos", MediaControls.widgetSubtitle(WidgetMode.PAUSED, "Los Vientos", false))
        assertEquals("Toca para seguir", MediaControls.widgetSubtitle(WidgetMode.CLOSED, "x", true))
        assertEquals("Toca reproducir para seguir", MediaControls.widgetSubtitle(WidgetMode.CLOSED, "x", false))
        assertEquals(
            "Android cerró spitifo. Toca reproducir para seguir en 1:24.",
            MediaControls.closedMessage(84_900),
        )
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
        assertTrue(MediaControls.widgetDue(signatureChanged = true, sinceLastMs = 0))
        assertFalse(MediaControls.widgetDue(signatureChanged = false, sinceLastMs = 14_999))
        assertTrue(MediaControls.widgetDue(signatureChanged = false, sinceLastMs = 15_000))
    }

    @Test
    fun onlyKnownLaunchCommandsPass() {
        assertEquals("play", MediaControls.launchCommand("play"))
        assertEquals("shuffle-likes", MediaControls.launchCommand("shuffle-likes"))
        assertNull(MediaControls.launchCommand("next"))
        assertNull(MediaControls.launchCommand(null))
    }
}
