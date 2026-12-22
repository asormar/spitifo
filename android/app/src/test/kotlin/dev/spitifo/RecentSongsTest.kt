package dev.spitifo

import dev.spitifo.RecentSongs.Song
import java.io.File
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class RecentSongsTest {

    @get:Rule val tmp = TemporaryFolder()
    private val dir get() = File(tmp.root, "recent")
    private fun song(id: String, track: String = """{"key":"$id"}""") = Song(id, "Tema $id", "Artista", track)

    @Test
    fun newestFirstWithoutRepeatsAndNeverMoreThanFour() {
        val recent = RecentSongs(dir)
        for (id in listOf("a", "b", "c", "a", "d", "e")) recent.remember(song(id))
        assertEquals(listOf("e", "d", "a", "c"), recent.list().map { it.id })
        assertEquals("""[{"key":"e"},{"key":"d"},{"key":"a"},{"key":"c"}]""", recent.tracksJson())
    }

    @Test
    fun survivesAProcessDeath() {
        RecentSongs(dir).apply {
            remember(song("a"))
            remember(Song("b", "Con\nsalto", "Ñandú «é»", """{"key":"b","title":"x\\ny"}"""))
            putArt("b", byteArrayOf(1, 2, 3))
        }
        val again = RecentSongs(dir)
        assertEquals(listOf("b", "a"), again.list().map { it.id })
        assertEquals("Con salto", again.list()[0].title)
        assertEquals("Ñandú «é»", again.list()[0].artist)
        assertArrayEquals(byteArrayOf(1, 2, 3), again.art("b"))
    }

    @Test
    fun aDroppedSongTakesItsCoverWithIt() {
        val recent = RecentSongs(dir)
        for (id in listOf("a", "b", "c", "d")) {
            recent.remember(song(id))
            recent.putArt(id, byteArrayOf(1))
        }
        recent.remember(song("e"))
        assertNull(recent.art("a"))
        assertTrue(recent.forget(listOf("b", "zzz")))
        assertNull(recent.art("b"))
        assertEquals(listOf("e", "d", "c"), recent.list().map { it.id })
        // The index and the two covers that are left.
        assertEquals(3, dir.list()?.size)
        assertFalse(recent.forget(listOf("b")))
    }

    @Test
    fun forgettingEverythingLeavesNothingBehind() {
        val recent = RecentSongs(dir)
        recent.remember(song("a"))
        recent.putArt("a", byteArrayOf(1))
        recent.forget(listOf("a"))
        assertTrue(RecentSongs(dir).list().isEmpty())
        assertEquals("[]", recent.tracksJson())
        assertEquals(1, dir.list()?.size)
        assertEquals(0L, File(dir, "songs").length())
    }

    @Test
    fun everythingIsBounded() {
        val recent = RecentSongs(dir)
        recent.remember(Song("a", "t".repeat(5_000), "a", "x".repeat(RecentSongs.MAX_TRACK + 1)))
        assertEquals(200, recent.list()[0].title.length)
        // Too big to keep: still shown, but it cannot be replayed.
        assertEquals("", recent.list()[0].track)
        assertEquals("[]", recent.tracksJson())
        recent.putArt("a", ByteArray(RecentSongs.MAX_ART + 1))
        assertNull(recent.art("a"))
        recent.putArt("not remembered", byteArrayOf(1))
        assertNull(recent.art("not remembered"))
        recent.remember(Song("", "sin id", ""))
        assertEquals(1, recent.list().size)
    }

    @Test
    fun aSongSeenWithoutItsTrackKeepsTheOneItHad() {
        val recent = RecentSongs(dir)
        recent.remember(song("a"))
        recent.remember(song("b"))
        recent.remember(song("a", track = ""))
        assertEquals("""{"key":"a"}""", recent.list()[0].track)
    }

    @Test
    fun aBrokenFileIsAnEmptyList() {
        dir.mkdirs()
        File(dir, "songs").writeText("only\ntwo")
        assertTrue(RecentSongs(dir).list().isEmpty())
    }
}
