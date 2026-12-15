package dev.spitifo

import android.app.Application
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Log
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Updates the app from its own GitHub release: downloads the APK, checks it and
 * hands it to the system installer, which is the one that asks the user.
 *
 * The page calls it through `SpitifoAndroid.installUpdate(url, sha256, version)`
 * (frontend/src/update/bridge.js) and follows along with the `spitifo:update`
 * window event; [sink] is where those events leave from.
 *
 * Order, and what stops it:
 *  1. arguments: the URL must be a release download of this repository
 *     ([UpdateChecks.isReleaseUrl]), the SHA-256 a real digest, the version X.Y.Z;
 *  2. "install unknown apps" for this app (system settings, once);
 *  3. download into cacheDir/update, every redirect hop checked, SHA-256 computed
 *     as the bytes arrive;
 *  4. [UpdateChecks.verify]: same package, same signer (the release key's SHA-1
 *     in release builds), versionCode newer than the running one;
 *  5. the APK is streamed into a PackageInstaller session and the file deleted;
 *     the system shows its confirmation and replaces the app.
 *
 * The downloaded file never outlives the call: it is deleted as soon as the
 * installer has its own copy, and on every failure.
 */
class UpdateInstaller(
    private val app: Application,
    private val urlPolicy: (String) -> Boolean = UpdateChecks::isReleaseUrl,
    private val redirectPolicy: (String) -> Boolean = UpdateChecks::isAllowedRedirect,
) {

    /** `(phase, progress 0..1, error)`: called from any thread. */
    @Volatile
    var sink: ((String, Double, String?) -> Unit)? = null

    private val running = AtomicBoolean(false)
    @Volatile
    private var startedAt = 0L

    private val dir: File get() = File(app.cacheDir, "update")
    private val prefs get() = app.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    /** Deletes whatever a killed process left behind. Cheap: call at startup. */
    fun cleanUp() {
        dir.deleteRecursively()
    }

    /**
     * Entry point from the page. Returns at once: everything slow runs on its
     * own thread, and the outcome is only ever reported through [sink].
     */
    fun install(url: String, sha256: String, version: String) {
        val digest = UpdateChecks.normalizeSha256(sha256)
        if (!urlPolicy(url) || digest == null || UpdateChecks.versionCodeOf(version) == null) {
            Log.w(TAG, "update refused: bad arguments")
            emit(PHASE_ERROR, 0.0, UpdateChecks.Failure.OTHER)
            return
        }
        val stale = System.currentTimeMillis() - startedAt > STALE_MS
        if (!running.compareAndSet(false, true)) {
            if (!stale) return // one at a time: the page is already following it
            startedAt = 0L
        }
        startedAt = System.currentTimeMillis()
        emit(PHASE_DOWNLOAD, 0.0)
        if (!app.packageManager.canRequestPackageInstalls()) {
            // First time: the system asks in its own settings screen, and we pick
            // the update up again in onAppResumed (or after a restart of the app).
            prefs.edit()
                .putString(KEY_URL, url).putString(KEY_SHA, digest).putString(KEY_VERSION, version)
                .putLong(KEY_AT, System.currentTimeMillis()).apply()
            running.set(false)
            try {
                app.startActivity(
                    Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${app.packageName}"))
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                )
            } catch (e: Exception) {
                Log.w(TAG, "cannot open the unknown-apps screen", e)
                prefs.edit().clear().apply()
                emit(PHASE_ERROR, 0.0, UpdateChecks.Failure.OTHER)
            }
            return
        }
        Thread({ run(url, digest, version) }, "spitifo-update").apply { isDaemon = true }.start()
    }

    /**
     * The user may have come back from the "install unknown apps" screen: carry
     * on with the update that was waiting for it, or tell the page it was
     * declined. A request older than [PENDING_MS] is a leftover and is dropped.
     */
    fun onAppResumed() {
        val p = prefs
        val url = p.getString(KEY_URL, null) ?: return
        val sha = p.getString(KEY_SHA, "") ?: ""
        val version = p.getString(KEY_VERSION, "") ?: ""
        val fresh = System.currentTimeMillis() - p.getLong(KEY_AT, 0L) < PENDING_MS
        p.edit().clear().apply()
        if (!fresh) return
        if (app.packageManager.canRequestPackageInstalls()) {
            install(url, sha, version)
        } else {
            emit(PHASE_ERROR, 0.0, UpdateChecks.Failure.CANCELLED)
        }
    }

    // ---------------------------------------------------------------- the run

    private fun run(url: String, sha256: String, version: String) {
        var apk: File? = null
        var handedOver = false
        try {
            dir.deleteRecursively()
            dir.mkdirs()
            apk = File(dir, "spitifo-update.apk")
            val digest = download(url, apk)
            if (digest != sha256) {
                Log.w(TAG, "update refused: checksum mismatch")
                fail(UpdateChecks.Failure.CHECKSUM)
                return
            }
            emit(PHASE_VERIFY, 0.0)
            val problem = verify(apk, version)
            if (problem != null) {
                Log.w(TAG, "update refused: ${problem.code}")
                fail(problem)
                return
            }
            emit(PHASE_VERIFY, 1.0)
            commit(apk)
            handedOver = true
        } catch (e: IOException) {
            Log.w(TAG, "update download failed", e)
            fail(UpdateChecks.Failure.NETWORK)
        } catch (e: Exception) {
            Log.w(TAG, "update failed", e)
            fail(UpdateChecks.Failure.OTHER)
        } finally {
            // The installer has its own copy by now (or there is nothing to keep).
            apk?.delete()
            dir.delete()
            // After a hand-over the status receiver is what ends the run.
            if (!handedOver) running.set(false)
        }
    }

    /** Downloads [url] into [dest] and returns the SHA-256 of what arrived. */
    private fun download(url: String, dest: File): String {
        val md = MessageDigest.getInstance("SHA-256")
        var current = url
        var hops = 0
        while (true) {
            val conn = URI(current).toURL().openConnection() as HttpURLConnection
            try {
                conn.instanceFollowRedirects = false
                conn.connectTimeout = 20_000
                conn.readTimeout = 30_000
                conn.setRequestProperty("User-Agent", "spitifo-android")
                val code = conn.responseCode
                if (code in 300..399) {
                    val next = conn.getHeaderField("Location")
                        ?: throw IOException("redirect without Location")
                    current = URI(current).resolve(next).toString()
                    if (++hops > MAX_REDIRECTS || !redirectPolicy(current)) {
                        throw IllegalStateException("redirect not allowed")
                    }
                    continue
                }
                if (code != HttpURLConnection.HTTP_OK) throw IOException("HTTP $code")
                val total = conn.contentLengthLong
                if (total > UpdateChecks.MAX_BYTES) throw IllegalStateException("too big")
                var done = 0L
                var lastShown = -1.0
                conn.inputStream.use { input ->
                    dest.outputStream().use { out ->
                        val buf = ByteArray(64 * 1024)
                        while (true) {
                            val n = input.read(buf)
                            if (n < 0) break
                            out.write(buf, 0, n)
                            md.update(buf, 0, n)
                            done += n
                            if (done > UpdateChecks.MAX_BYTES) throw IllegalStateException("too big")
                            if (total > 0) {
                                val p = done.toDouble() / total
                                if (p - lastShown >= 0.01) {
                                    lastShown = p
                                    emit(PHASE_DOWNLOAD, p)
                                }
                            }
                        }
                    }
                }
                if (total > 0 && done != total) throw IOException("truncated download")
                emit(PHASE_DOWNLOAD, 1.0)
                return md.digest().joinToString("") { "%02x".format(it.toInt() and 0xff) }
            } finally {
                conn.disconnect()
            }
        }
    }

    /** Reads the APK the way the system will, and runs the policy on it. */
    @Suppress("DEPRECATION")
    private fun verify(apk: File, version: String): UpdateChecks.Failure? {
        val pm = app.packageManager
        val flags = PackageManager.GET_SIGNING_CERTIFICATES
        val candidate = pm.getPackageArchiveInfo(apk.absolutePath, flags) ?: return UpdateChecks.Failure.OTHER
        val installed = pm.getPackageInfo(app.packageName, flags)
        return UpdateChecks.verify(
            apk = identity(candidate),
            installed = identity(installed),
            version = version,
            pinned = if (BuildConfig.DEBUG) null else UpdateChecks.RELEASE_SHA1,
        )
    }

    @Suppress("DEPRECATION")
    private fun identity(info: android.content.pm.PackageInfo): UpdateChecks.ApkIdentity {
        val signing = info.signingInfo
        // More than one signer, or none readable, comes out as an empty list or
        // a list verify() refuses: never a pass.
        val signers = if (signing == null || signing.hasMultipleSigners()) {
            emptyList()
        } else {
            signing.apkContentsSigners.map { it.toByteArray() }
        }
        return UpdateChecks.ApkIdentity(info.packageName, info.longVersionCode, info.versionName, signers)
    }

    /** Streams [apk] into a PackageInstaller session and commits it. */
    private fun commit(apk: File) {
        val installer = app.packageManager.packageInstaller
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
            .apply {
                setAppPackageName(app.packageName)
                setSize(apk.length())
            }
        val id = installer.createSession(params)
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                onStatus(this, intent)
            }
        }
        try {
            installer.openSession(id).use { session ->
                session.openWrite("spitifo-update.apk", 0, apk.length()).use { out ->
                    apk.inputStream().use { it.copyTo(out) }
                    session.fsync(out)
                }
                val filter = IntentFilter(ACTION_STATUS)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    app.registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED)
                } else {
                    app.registerReceiver(receiver, filter)
                }
                // Mutable on purpose: the system adds the status extras to it.
                val pending = PendingIntent.getBroadcast(
                    app, id,
                    Intent(ACTION_STATUS).setPackage(app.packageName),
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE,
                )
                emit(PHASE_INSTALL, 0.0)
                // The replace kills this process: the new version reads this
                // flag (UpdateRelauncher) to know it should open itself again.
                prefs.edit().putLong(KEY_RELAUNCH_AT, System.currentTimeMillis()).apply()
                session.commit(pending.intentSender)
            }
        } catch (e: Exception) {
            prefs.edit().remove(KEY_RELAUNCH_AT).apply()
            runCatching { app.unregisterReceiver(receiver) }
            runCatching { installer.abandonSession(id) }
            throw e
        }
    }

    /** What the system installer reports back: ask the user, finish, or fail. */
    private fun onStatus(receiver: BroadcastReceiver, intent: Intent) {
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        Log.i(TAG, "installer status $status ${intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)}")
        when (status) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                // The system's own confirmation screen (it is what asks the user).
                @Suppress("DEPRECATION")
                val confirm = intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)
                try {
                    app.startActivity(confirm?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                    emit(PHASE_INSTALL, 0.5)
                } catch (e: Exception) {
                    Log.w(TAG, "cannot show the install confirmation", e)
                    finish(receiver, UpdateChecks.Failure.OTHER)
                }
            }
            PackageInstaller.STATUS_SUCCESS -> finish(receiver, null)
            PackageInstaller.STATUS_FAILURE_ABORTED -> finish(receiver, UpdateChecks.Failure.CANCELLED)
            PackageInstaller.STATUS_FAILURE_CONFLICT -> finish(receiver, UpdateChecks.Failure.SIGNATURE)
            else -> finish(receiver, UpdateChecks.Failure.OTHER)
        }
    }

    private fun finish(receiver: BroadcastReceiver, failure: UpdateChecks.Failure?) {
        // Declined or failed: the app is still here, nobody has to reopen it.
        if (failure != null) prefs.edit().remove(KEY_RELAUNCH_AT).apply()
        runCatching { app.unregisterReceiver(receiver) }
        running.set(false)
        if (failure != null) emit(PHASE_ERROR, 0.0, failure)
    }

    private fun fail(failure: UpdateChecks.Failure) = emit(PHASE_ERROR, 0.0, failure)

    private fun emit(phase: String, progress: Double, failure: UpdateChecks.Failure? = null) {
        sink?.invoke(phase, progress.coerceIn(0.0, 1.0), failure?.code)
    }

    companion object {
        /**
         * True once (and only if) this update was started from the app and is
         * recent: the new version calls it from MY_PACKAGE_REPLACED.
         */
        fun takeRelaunchFlag(context: Context): Boolean {
            val p = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            val at = p.getLong(KEY_RELAUNCH_AT, 0L)
            p.edit().remove(KEY_RELAUNCH_AT).apply()
            return at > 0 && System.currentTimeMillis() - at < STALE_MS
        }

        private const val TAG = "SpitifoUpdate"
        const val PHASE_DOWNLOAD = "download"
        const val PHASE_VERIFY = "verify"
        const val PHASE_INSTALL = "install"
        const val PHASE_ERROR = "error"
        private const val ACTION_STATUS = "dev.spitifo.UPDATE_STATUS"
        private const val MAX_REDIRECTS = 5
        /** A run with no end in sight (the dialog was ignored) stops blocking after this. */
        private const val STALE_MS = 15L * 60 * 1000
        /** How long a request waits for the user to grant "install unknown apps". */
        private const val PENDING_MS = 10L * 60 * 1000
        private const val PREFS = "spitifo_update"
        private const val KEY_URL = "url"
        private const val KEY_SHA = "sha256"
        private const val KEY_VERSION = "version"
        private const val KEY_AT = "at"
        private const val KEY_RELAUNCH_AT = "relaunch_at"
    }
}
