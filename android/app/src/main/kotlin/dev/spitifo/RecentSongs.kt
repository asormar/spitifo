package dev.spitifo

import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest

/**
 * The last songs played, for the widgets: with nothing playing they show them
 * and the play button puts the newest one on again.
 *
 * Lives in one private folder that is left out of backups. Bounded on every
 * side: [MAX] songs, each with its texts cut, the page's track (what the engine
 * needs to play it, opaque here) and a small cover, or without them when they
 * are too big. Plain files and no Android, so it runs as a JVM test. Used from
 * the widgets' worker and from the WebView's thread, hence synchronized.
 */
class RecentSongs(private val dir: File) {

    /** [track] is the page's JSON for the song, "" when it cannot be replayed. */
    data class Song(val id: String, val title: String, val artist: String, val track: String = "")

    private var songs: List<Song>? = null

    /** Newest first. */
    @Synchronized
    fun list(): List<Song> = songs ?: decode(read()).also { songs = it }

    /** Puts [song] first. Without a track it keeps the one it already had. */
    @Synchronized
    fun remember(song: Song) {
        val before = list()
        val known = before.firstOrNull { it.id == song.id }
        val clean = Song(
            id = song.id,
            title = line(song.title),
            artist = line(song.artist),
            track = song.track.takeIf { it.isNotEmpty() && it.length <= MAX_TRACK && '\n' !in it }
                ?: known?.track.orEmpty(),
        )
        if (clean.id.isEmpty() || clean.id.length > MAX_ID || '\n' in clean.id) return
        if (before.firstOrNull() == clean) return
        save((listOf(clean) + before.filter { it.id != clean.id }).take(MAX))
    }

    /** Drops [ids] and their covers; true when something was forgotten. */
    @Synchronized
    fun forget(ids: Collection<String>): Boolean {
        val before = list()
        val left = before.filter { it.id !in ids }
        if (left.size == before.size) return false
        save(left)
        return true
    }

    @Synchronized
    fun putArt(id: String, jpeg: ByteArray) {
        if (jpeg.size > MAX_ART || list().none { it.id == id }) return
        write(artFile(id), jpeg)
    }

    @Synchronized
    fun art(id: String): ByteArray? = try {
        artFile(id).takeIf { it.isFile }?.readBytes()
    } catch (e: IOException) {
        null
    }

    /** The replayable tracks as the JSON array the page asks for. */
    fun tracksJson(): String =
        list().map { it.track }.filter { it.isNotEmpty() }.joinToString(",", "[", "]")

    // ---------------------------------------------------------------- files

    private fun save(next: List<Song>) {
        songs = next
        write(File(dir, INDEX), encode(next).toByteArray())
        val keep = next.map { artFile(it.id).name }.toSet() + INDEX
        dir.listFiles()?.forEach { if (it.name !in keep) it.delete() }
    }

    private fun read(): String = try {
        File(dir, INDEX).takeIf { it.isFile }?.readText().orEmpty()
    } catch (e: IOException) {
        ""
    }

    /** Through a temporary file: a process death never leaves half a file. */
    private fun write(file: File, bytes: ByteArray) {
        val tmp = File(dir, "${file.name}.tmp")
        try {
            dir.mkdirs()
            tmp.writeBytes(bytes)
            Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING)
        } catch (e: IOException) {
            tmp.delete()
        }
    }

    private fun artFile(id: String): File {
        val sha = MessageDigest.getInstance("SHA-1").digest(id.toByteArray())
        return File(dir, sha.joinToString("") { "%02x".format(it) } + ".jpg")
    }

    companion object {
        /** The one on top and the three that peek out behind it. */
        const val MAX = 4
        const val MAX_TRACK = 16 * 1024
        const val MAX_ART = 64 * 1024
        private const val MAX_ID = 2 * 1024
        private const val MAX_TEXT = 200
        private const val INDEX = "songs"

        private fun line(text: String) = text.replace('\n', ' ').take(MAX_TEXT)

        /** Four lines per song; JSON never holds a raw line break. */
        fun encode(songs: List<Song>): String =
            songs.joinToString("") { "${it.id}\n${it.title}\n${it.artist}\n${it.track}\n" }

        fun decode(text: String): List<Song> =
            text.split('\n').chunked(4).filter { it.size == 4 && it[0].isNotEmpty() }
                .map { (id, title, artist, track) -> Song(id, title, artist, track) }
                .take(MAX)
    }
}
