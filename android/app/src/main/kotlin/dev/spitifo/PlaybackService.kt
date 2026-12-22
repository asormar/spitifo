package dev.spitifo

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.drawable.Icon
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import org.json.JSONObject

/**
 * Owns the framework media session and the media notification for the WebView.
 *
 * The audio itself still lives in the WebView: this service never decodes a
 * note. What it adds is the system-facing half of a player — metadata, a seek
 * bar, transport buttons and a foreground state — plus a partial wake lock so
 * the screen going off cannot suspend the process mid-track. Every button is
 * forwarded to the page through [MediaActionRelay] and applied by the engine;
 * there is deliberately no second copy of the playback state here, only the
 * last snapshot the page reported.
 */
class PlaybackService : Service() {

    private val backend: Backend get() = (application as SpitifoApp).backend

    private lateinit var mediaSession: MediaSession
    private var wakeLock: PowerManager.WakeLock? = null

    /* La pagina solo avisa al cambiar de estado (play, pausa, pista): una pista
       de mas de diez minutos no traeria ningun refresh. Mientras suena, el
       plazo del wake lock se renueva solo cada cinco minutos. */
    private val renewWakeLock = object : Runnable {
        override fun run() {
            if (stopped || !(playing || buffering)) return
            wakeLock?.acquire(WAKE_LOCK_TIMEOUT_MS)
            main.postDelayed(this, WAKE_LOCK_RENEW_MS)
        }
    }
    private var foregrounded = false
    private var stopped = false

    private var id = ""
    private var title = ""
    private var artist = ""
    private var artworkUrl = ""
    private var playing = false
    private var buffering = false
    private var positionMs = 0L
    private var durationMs = 0L
    private var hasNext = false
    private var album = ""
    /** null: the track cannot be saved (a 30 s preview), so no heart. */
    private var liked: Boolean? = null
    private var shuffle = false
    private var repeat = "off"
    private var hasTrack = false

    /** The page's own track, sent once per song, for the widgets to replay. */
    private var track = ""
    /** The song already kept as the last one played. */
    private var playedId: String? = null

    /** Widgets repaint on any change but the position, which waits a tick. */
    private var widgetSignature = ""
    private var widgetPaintedAt = 0L
    private var reportedAt = 0L

    /* Reported by the page for completeness; prev stays actionable even with
       no earlier track because the engine restarts the current one. */
    @Suppress("unused")
    private var hasPrev = false

    /** Last artwork that was asked for; a late download for an old track is dropped. */
    @Volatile
    private var requestedArtwork: String? = null
    private var cachedBitmap: Bitmap? = null

    override fun onCreate() {
        super.onCreate()
        createChannel()
        mediaSession = MediaSession(this, "spitifo-playback").apply {
            setCallback(object : MediaSession.Callback() {
                override fun onPlay() = MediaActionRelay.dispatch("play")
                override fun onPause() = MediaActionRelay.dispatch("pause")
                override fun onSkipToNext() = MediaActionRelay.dispatch("next")
                override fun onSkipToPrevious() = MediaActionRelay.dispatch("prev")
                override fun onSeekTo(pos: Long) = MediaActionRelay.dispatch("seekto", pos / 1000.0)
                override fun onCustomAction(action: String, extras: Bundle?) {
                    if (action == MediaControls.LIKE || action == MediaControls.SHUFFLE) {
                        MediaActionRelay.dispatch(action)
                    }
                }
            })
            /* D5: Siguiente keeps its slot on the last track, so Me gusta and
               Aleatorio never jump into it. Previous always has an action. */
            setExtras(
                Bundle().apply {
                    putBoolean(SLOT_RESERVATION_NEXT, true)
                    putBoolean(SLOT_RESERVATION_PREV, true)
                },
            )
            isActive = true
        }
        instance = this
        Log.i(TAG, "playback service created")
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        createChannel()
        pageAction(intent?.action)?.let { MediaActionRelay.dispatch(it) }
        val json = intent?.getStringExtra(EXTRA_UPDATE)
        if (json != null) {
            // A startForegroundService call must reach startForeground quickly,
            // even when the first snapshot turns out to be paused; refresh()
            // detaches again right below in that case.
            if (!foregrounded) enterForeground()
            applyUpdate(json)
        } else if (!foregrounded && intent?.action == null) {
            enterForeground()
            refresh()
        } else if (intent?.action != null && !hasTrack) {
            // A widget button reached a service that had died with the app: no
            // page will answer, so leave the widgets in "closed" and go away.
            clearAndStop(keepLast = true)
        }
        return START_NOT_STICKY
    }

    private fun enterForeground() {
        // Resuming from a detached notification calls this with the app in the
        // background, where Android 12+ may refuse it. The music still plays and
        // the notification is still posted; only the foreground guarantee is lost.
        try {
            startForeground(
                NOTIFICATION_ID,
                buildNotification(),
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK,
            )
            foregrounded = true
        } catch (e: android.app.ForegroundServiceStartNotAllowedException) {
            Log.w(TAG, "not allowed to enter the foreground now", e)
            notificationManager().notify(NOTIFICATION_ID, buildNotification())
        } catch (e: RuntimeException) {
            Log.w(TAG, "could not enter the foreground", e)
            notificationManager().notify(NOTIFICATION_ID, buildNotification())
        }
    }

    /** Applies one JSON snapshot from the page. Main thread only. */
    private fun applyUpdate(json: String) {
        try {
            val o = JSONObject(json)
            val art = o.optString("artwork", "")
            val wasPlaying = playing
            val previousPosition = positionMs
            val newId = o.optString("id", "")
            o.optJSONObject("track").let { if (it != null) track = it.toString() else if (newId != id) track = "" }
            id = newId
            title = o.optString("title", "")
            artist = o.optString("artist", "")
            album = o.optString("album", "")
            liked = if (o.has("liked") && !o.isNull("liked")) o.optBoolean("liked") else null
            shuffle = o.optBoolean("shuffle", false)
            repeat = MediaControls.repeatMode(o.optString("repeat", "off"))
            hasTrack = true
            reportedAt = SystemClock.elapsedRealtime()
            playing = o.optBoolean("playing", false)
            buffering = o.optBoolean("buffering", false)
            positionMs = (number(o, "position") * 1000).toLong().coerceAtLeast(0)
            durationMs = (number(o, "duration") * 1000).toLong().coerceAtLeast(0)
            hasNext = o.optBoolean("hasNext", false)
            hasPrev = o.optBoolean("hasPrev", false)
            // The new title must not sit next to the old cover while the new
            // one downloads; the widgets know by the address that it changed.
            val newArt = art != artworkUrl
            if (newArt) {
                artworkUrl = art
                requestedArtwork = art
                cachedBitmap = null
                widgetSignature = ""
            }
            if (playing && id.isNotEmpty() && id != playedId) {
                playedId = id
                PlayerWidgets.played(applicationContext, id, title, artist, track)
            }
            // The last known position is kept on disk at once on pause and on
            // a seek, not only on the next 15 s widget tick.
            val paused = wasPlaying && !playing
            val seeked = !playing && positionMs != previousPosition
            if (paused || seeked) PlayerWidgets.remember(applicationContext, widgetState())
            refresh()
            // After refresh: the widgets must know the song before its cover.
            if (newArt && art.isNotEmpty()) artworkExecutor.execute { loadArtwork(art) }
        } catch (e: Exception) {
            Log.w(TAG, "ignored a malformed media update", e)
        }
    }

    private fun number(o: JSONObject, key: String): Double {
        if (o.isNull(key)) return 0.0
        val n = o.optDouble(key, 0.0)
        return if (n.isFinite()) n else 0.0
    }

    /** Off the main thread: both the request and the bitmap decode are slow. */
    private fun loadArtwork(url: String) {
        var bitmap: Bitmap? = null
        try {
            // D4: iTunes covers come as 100x100; the same path serves 1000x1000.
            val large = MediaControls.artworkUrl(url)
            bitmap = fetchArtwork(large)
            if (bitmap == null && large != url) bitmap = fetchArtwork(url)
        } catch (e: Exception) {
            Log.w(TAG, "could not load artwork $url", e)
        }
        if (requestedArtwork == url) PlayerWidgets.artwork(applicationContext, url, bitmap)
        main.post {
            if (stopped || requestedArtwork != url) return@post
            cachedBitmap = bitmap
            refresh()
        }
    }

    private fun fetchArtwork(url: String): Bitmap? {
        // Library artwork comes back as a relative /api/... path; the backend
        // only answers with the per-launch secret, which in-app code may read
        // (the WebView gets it as a cookie instead, but it cannot hand it here).
        val absolute = if (url.startsWith("/")) {
            val port = backend.port
            if (port <= 0) return null
            "http://127.0.0.1:$port$url"
        } else {
            url
        }
        if (!absolute.startsWith("http://") && !absolute.startsWith("https://")) return null

        val conn = URL(absolute).openConnection() as HttpURLConnection
        conn.connectTimeout = 5_000
        conn.readTimeout = 10_000
        conn.instanceFollowRedirects = true
        if (url.startsWith("/")) conn.setRequestProperty("x-spitifo-token", backend.authToken)
        try {
            if (conn.responseCode !in 200..299) return null
            val bytes = conn.inputStream.use { readLimited(it, MAX_ART_BYTES) } ?: return null
            return downscale(bytes)
        } finally {
            conn.disconnect()
        }
    }

    /** Capped so a hostile CDN cannot make the notification allocate for ever. */
    private fun readLimited(stream: InputStream, max: Int): ByteArray? {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(8 * 1024)
        var total = 0
        while (true) {
            val n = stream.read(buf)
            if (n < 0) break
            total += n
            if (total > max) return null
            out.write(buf, 0, n)
        }
        return out.toByteArray()
    }

    /** Decode at the smallest useful sample size, then cap the longest edge. */
    private fun downscale(bytes: ByteArray): Bitmap? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        var sample = 1
        while (bounds.outWidth / sample / 2 >= ART_SIZE && bounds.outHeight / sample / 2 >= ART_SIZE) {
            sample *= 2
        }
        val bitmap = BitmapFactory.decodeByteArray(
            bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = sample },
        ) ?: return null
        val ratio = ART_SIZE.toFloat() / maxOf(bitmap.width, bitmap.height)
        if (ratio >= 1f) return bitmap
        return Bitmap.createScaledBitmap(
            bitmap,
            (bitmap.width * ratio).toInt().coerceAtLeast(1),
            (bitmap.height * ratio).toInt().coerceAtLeast(1),
            true,
        )
    }

    /** Republishes metadata, transport state and the notification together. */
    private fun refresh() {
        if (stopped) return
        val meta = MediaMetadata.Builder()
            .putString(MediaMetadata.METADATA_KEY_TITLE, title)
            .putString(MediaMetadata.METADATA_KEY_ARTIST, artist)
            .putLong(MediaMetadata.METADATA_KEY_DURATION, durationMs)
        if (album.isNotEmpty()) meta.putString(MediaMetadata.METADATA_KEY_ALBUM, album)
        cachedBitmap?.let { meta.putBitmap(MediaMetadata.METADATA_KEY_ART, it) }
        mediaSession.setMetadata(meta.build())

        val state = when {
            buffering -> PlaybackState.STATE_BUFFERING
            playing -> PlaybackState.STATE_PLAYING
            else -> PlaybackState.STATE_PAUSED
        }
        var actions = PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or
            PlaybackState.ACTION_PLAY_PAUSE or PlaybackState.ACTION_SKIP_TO_PREVIOUS or
            PlaybackState.ACTION_SEEK_TO
        if (hasNext) actions = actions or PlaybackState.ACTION_SKIP_TO_NEXT
        /* elapsedRealtime is the clock the system expects for updateTime: it
           advances during deep sleep, so the seek bar keeps moving on its own
           instead of freezing at the last reported position. */
        /* Paused or buffering, the speed is 0: otherwise the system keeps
           moving the bar from the last position on its own. */
        val playback = PlaybackState.Builder()
            .setState(
                state, positionMs, MediaControls.playbackSpeed(playing, buffering),
                SystemClock.elapsedRealtime(),
            )
            .setActions(actions)
        // D1-D3: the two custom slots of the Android 13+ player, in order.
        for (custom in MediaControls.customActions(liked, shuffle)) {
            playback.addCustomAction(
                PlaybackState.CustomAction.Builder(custom.action, custom.label, iconRes(custom.icon)).build(),
            )
        }
        mediaSession.setPlaybackState(playback.build())
        publishWidgets()

        val notification = buildNotification()
        if (playing || buffering) {
            if (!foregrounded) enterForeground() else notificationManager().notify(NOTIFICATION_ID, notification)
            // Un acquire() sin plazo no tiene red de seguridad si algun camino
            // futuro deja `playing = true` sin volver a `false`. El plazo se
            // renueva en cada refresh (la pagina los manda seguido mientras
            // suena), asi que una sesion real nunca lo nota; uno que se queda
            // trabado se suelta solo en minutos, no al matar el proceso.
            val lock = wakeLock ?: getSystemService(PowerManager::class.java)
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "spitifo:playback")
                .apply { setReferenceCounted(false) }
            lock.acquire(WAKE_LOCK_TIMEOUT_MS)
            wakeLock = lock
            main.removeCallbacks(renewWakeLock)
            main.postDelayed(renewWakeLock, WAKE_LOCK_RENEW_MS)
        } else {
            main.removeCallbacks(renewWakeLock)
            wakeLock?.let { if (it.isHeld) it.release() }
            wakeLock = null
            if (foregrounded) {
                // The notification stays, but it can be swiped away while the
                // audio is stopped; ongoing is reserved for actual playback.
                @Suppress("DEPRECATION")
                stopForeground(Service.STOP_FOREGROUND_DETACH)
                foregrounded = false
            }
            notificationManager().notify(NOTIFICATION_ID, notification)
        }
    }

    private fun iconRes(icon: MediaControls.Icon): Int = when (icon) {
        MediaControls.Icon.HEART -> R.drawable.ic_heart
        MediaControls.Icon.HEART_FILL -> R.drawable.ic_heart_fill
        MediaControls.Icon.SHUFFLE -> R.drawable.ic_shuffle
        MediaControls.Icon.SHUFFLE_ON -> R.drawable.ic_shuffle_on
    }

    private fun widgetState(): PlayerWidgets.State = PlayerWidgets.State(
        id = id,
        title = title,
        artist = artist,
        artwork = artworkUrl,
        playing = playing,
        buffering = buffering,
        positionMs = positionMs,
        durationMs = durationMs,
        reportedAt = reportedAt,
        liked = liked,
        shuffle = shuffle,
        repeat = repeat,
        hasTrack = hasTrack,
    )

    /** The widgets follow every change; the bar, at most every 15 s. */
    private fun publishWidgets() {
        val sig = MediaControls.widgetFingerprint(
            title = title,
            artist = artist,
            playing = playing,
            buffering = buffering,
            positionMs = positionMs,
            durationMs = durationMs,
            liked = liked,
            shuffle = shuffle,
            repeat = repeat,
        )
        val now = SystemClock.elapsedRealtime()
        val changed = sig != widgetSignature
        if (!MediaControls.widgetDue(changed, playing && !buffering, now - widgetPaintedAt)) return
        widgetSignature = sig
        widgetPaintedAt = now
        if (changed) PlayerWidgets.publish(this, widgetState()) else PlayerWidgets.tick(this, widgetState())
    }

    private fun buildNotification(): Notification {
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val playPause = if (playing && !buffering) {
            action(ACTION_PAUSE, 2, R.drawable.ic_media_pause, "Pausar")
        } else {
            action(ACTION_PLAY, 2, R.drawable.ic_media_play, "Reproducir")
        }
        val style = Notification.MediaStyle()
            .setMediaSession(mediaSession.sessionToken)
            .setShowActionsInCompactView(0, 1, 2)
        val builder = Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_music)
            .setContentTitle(title.ifEmpty { "Spitifo" })
            .setContentText(artist)
            .setLargeIcon(cachedBitmap)
            .setContentIntent(open)
            .setStyle(style)
            .addAction(action(ACTION_PREV, 1, R.drawable.ic_media_prev, "Anterior"))
            .addAction(playPause)
            .addAction(action(ACTION_NEXT, 3, R.drawable.ic_media_next, "Siguiente"))
            .setOngoing(playing || buffering)
            .setOnlyAlertOnce(true)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
        /* Android 12 and older draw the buttons from the notification, not the
           PlaybackState: the same two custom actions go after the transport. */
        for (custom in MediaControls.customActions(liked, shuffle)) {
            val (serviceAction, code) = when (custom.action) {
                MediaControls.LIKE -> ACTION_LIKE to 4
                else -> ACTION_SHUFFLE to 5
            }
            builder.addAction(action(serviceAction, code, iconRes(custom.icon), custom.label))
        }
        return builder.build()
    }

    private fun action(serviceAction: String, requestCode: Int, icon: Int, label: String): Notification.Action {
        val intent = Intent(this, PlaybackService::class.java).setAction(serviceAction)
        val pending = PendingIntent.getService(
            this, requestCode, intent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        return Notification.Action.Builder(Icon.createWithResource(this, icon), label, pending).build()
    }

    private fun createChannel() {
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O) {
            notificationManager().createNotificationChannel(
                NotificationChannel(CHANNEL, "Reproducción", NotificationManager.IMPORTANCE_LOW),
            )
        }
    }

    private fun notificationManager(): NotificationManager =
        getSystemService(NotificationManager::class.java)

    private fun clearAndStop(keepLast: Boolean) {
        stopped = true
        // "closed" keeps the last track with the position reached; with
        // nothing stored that is already the "nothing plays" state.
        if (keepLast) {
            if (hasTrack) PlayerWidgets.closed(this, widgetState()) else PlayerWidgets.closed(this)
        } else {
            PlayerWidgets.clear(this)
        }
        notificationManager().cancel(NOTIFICATION_ID)
        mediaSession.isActive = false
        mediaSession.release()
        main.removeCallbacks(renewWakeLock)
        wakeLock?.let { if (it.isHeld) it.release() }
        wakeLock = null
        if (foregrounded) {
            @Suppress("DEPRECATION")
            stopForeground(Service.STOP_FOREGROUND_REMOVE)
            foregrounded = false
        }
        if (instance === this) instance = null
        stopSelf()
        Log.i(TAG, "playback service stopped")
    }

    /* Swiped away from recents: the WebView and its audio go with the task. */
    override fun onTaskRemoved(rootIntent: Intent?) {
        if (hasTrack) PlayerWidgets.closed(this, widgetState())
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        if (!stopped) {
            stopped = true
            if (hasTrack) PlayerWidgets.closed(this, widgetState())
            if (instance === this) instance = null
            main.removeCallbacks(renewWakeLock)
            wakeLock?.let { if (it.isHeld) it.release() }
            wakeLock = null
            try {
                mediaSession.isActive = false
                mediaSession.release()
            } catch (e: Exception) {
                Log.w(TAG, "could not release the media session", e)
            }
        }
        super.onDestroy()
    }

    companion object {
        private const val TAG = "Spitifo"
        private const val CHANNEL = "playback"
        private const val NOTIFICATION_ID = 2
        /* The system scales the cover down to config_mediaMetadataBitmapMaxSize
           (320 dp, about 960 px on a Pixel): more than this is wasted. */
        private const val ART_SIZE = 1024
        private const val MAX_ART_BYTES = 8 * 1024 * 1024
        private const val EXTRA_UPDATE = "dev.spitifo.media.update"
        private const val WAKE_LOCK_TIMEOUT_MS = 10 * 60 * 1000L
        private const val WAKE_LOCK_RENEW_MS = 5 * 60 * 1000L
        private const val ACTION_PLAY = "dev.spitifo.media.play"
        private const val ACTION_PAUSE = "dev.spitifo.media.pause"
        private const val ACTION_PREV = "dev.spitifo.media.prev"
        private const val ACTION_NEXT = "dev.spitifo.media.next"
        private const val ACTION_LIKE = "dev.spitifo.media.like"
        private const val ACTION_SHUFFLE = "dev.spitifo.media.shuffle"
        private const val ACTION_REPEAT = "dev.spitifo.media.repeat"

        /* MediaConstants.SESSION_EXTRAS_KEY_SLOT_RESERVATION_* (androidx.media),
           spelled out to avoid the dependency. */
        private const val SLOT_RESERVATION_NEXT =
            "android.media.playback.ALWAYS_RESERVE_SPACE_FOR.ACTION_SKIP_TO_NEXT"
        private const val SLOT_RESERVATION_PREV =
            "android.media.playback.ALWAYS_RESERVE_SPACE_FOR.ACTION_SKIP_TO_PREVIOUS"

        private val main = Handler(Looper.getMainLooper())
        private val artworkExecutor = Executors.newSingleThreadExecutor { r ->
            Thread(r, "spitifo-artwork").apply { isDaemon = true }
        }

        @Volatile
        private var instance: PlaybackService? = null

        /** Called from the WebView bridge, which runs on a WebView thread. */
        fun update(context: Context, json: String) {
            main.post {
                val app = context.applicationContext
                val service = instance
                if (service != null && !service.stopped) {
                    service.applyUpdate(json)
                } else {
                    val intent = Intent(app, PlaybackService::class.java).putExtra(EXTRA_UPDATE, json)
                    try {
                        app.startForegroundService(intent)
                    } catch (e: android.app.ForegroundServiceStartNotAllowedException) {
                        // Same guard as DownloadService: Android 12+ can refuse a
                        // foreground start from the background. Losing the
                        // notification is bad, but crashing the app is worse.
                        Log.w(TAG, "not allowed to start the playback service now", e)
                    } catch (e: RuntimeException) {
                        Log.w(TAG, "could not start the playback service", e)
                    }
                }
            }
        }

        /**
         * No track (or the Activity is gone): drop the notification entirely.
         * [keepLast] (the Activity is going away) leaves the widgets on the
         * last track in "closed"; without it they show that nothing plays.
         */
        fun clear(context: Context, keepLast: Boolean = false) {
            main.post {
                val app = context.applicationContext
                val service = instance
                if (service != null && !service.stopped) {
                    service.clearAndStop(keepLast)
                } else {
                    app.getSystemService(NotificationManager::class.java).cancel(NOTIFICATION_ID)
                    if (keepLast) PlayerWidgets.closed(app) else PlayerWidgets.clear(app)
                }
            }
        }

        fun isAlive(): Boolean = instance?.stopped == false

        /** What plays now and its cover, for a widget placed in the middle. */
        fun snapshot(): Pair<PlayerWidgets.State, Bitmap?>? =
            instance?.takeIf { !it.stopped && it.hasTrack }?.let { it.widgetState() to it.cachedBitmap }

        /** The page action behind one of this service's actions, or null. */
        fun pageAction(action: String?): String? = when (action) {
            ACTION_PLAY -> "play"
            ACTION_PAUSE -> "pause"
            ACTION_PREV -> "prev"
            ACTION_NEXT -> "next"
            ACTION_LIKE -> MediaControls.LIKE
            ACTION_SHUFFLE -> MediaControls.SHUFFLE
            ACTION_REPEAT -> MediaControls.REPEAT
            else -> null
        }

        /**
         * The same actions as the notification, for the widgets, delivered as a
         * broadcast to [MediaActionReceiver] instead of starting this service:
         * Android 12+ can refuse a service start from the background, while a
         * widget tap reaches the app as a broadcast and the receiver hands it
         * to the running page through [MediaActionRelay].
         */
        fun actionIntent(context: Context, action: String): PendingIntent {
            val (serviceAction, code) = when (action) {
                "play" -> ACTION_PLAY to 2
                "pause" -> ACTION_PAUSE to 2
                "prev" -> ACTION_PREV to 1
                "next" -> ACTION_NEXT to 3
                MediaControls.LIKE -> ACTION_LIKE to 4
                MediaControls.SHUFFLE -> ACTION_SHUFFLE to 5
                else -> ACTION_REPEAT to 6
            }
            val intent = Intent(context, MediaActionReceiver::class.java).setAction(serviceAction)
            return PendingIntent.getBroadcast(
                context, code, intent,
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
        }
    }
}
