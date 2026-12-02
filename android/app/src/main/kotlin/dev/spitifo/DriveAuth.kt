package dev.spitifo

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import com.chaquo.python.Python
import com.google.android.gms.auth.api.identity.AuthorizationRequest
import com.google.android.gms.auth.api.identity.AuthorizationResult
import com.google.android.gms.auth.api.identity.Identity
import com.google.android.gms.common.api.Scope
import java.io.File
import org.json.JSONObject

/**
 * The Android half of the Google Drive token bridge (ADR 0002, sections 2, 3
 * and 7).
 *
 * Desktop signs in with a loopback OAuth flow and keeps a refresh token on disk
 * (backend/app/cloud/connect.py, tokens.StoredTokenSource). Android has no
 * browser of its own and no client secret, so the host asks Identity Services
 * for a `drive.file` access token and pushes it into the embedded Python
 * backend (`backend.app.cloud.android.set_token`), which serves it with
 * `StaticTokenSource`.
 *
 * One instance per Activity: it holds the pending consent result, the last push
 * time and the silent-refresh timer, all of which die with the Activity.
 *
 * The token is never logged.
 */
class DriveAuth(private val activity: Activity) {

    private val main = Handler(Looper.getMainLooper())

    /**
     * Every silent step (start, push, cache, timer) asks this before it acts:
     * the Disconnect button clears the persisted flag without calling Kotlin,
     * so the flag is the only way to learn about it.
     */
    private val gate = DriveRefreshGate(
        connected = { persistedConnected(activity.applicationContext) },
        schedule = { tick, delay -> main.postDelayed(tick, delay) },
        unschedule = { tick -> main.removeCallbacks(tick) },
        refresh = {
            Log.i(TAG, "scheduled silent refresh")
            authorize(interactive = false)
        },
    )

    /** elapsedRealtime of the last token pushed to Python, or 0. */
    @Volatile
    private var lastPushAt = 0L

    /**
     * Interactive sign-in: the user asked for it from the Connect dialog, so a
     * consent screen is allowed. Always called on the UI thread.
     */
    fun connect() = authorize(interactive = true)

    /**
     * Silent refresh: startup, onResume and the ~50 min timer. Never prompts —
     * a consent screen popping out of nowhere is worse than an expired token,
     * and the user can always reconnect from the dialog. After a disconnect it
     * does nothing and drops the timer.
     */
    fun refreshSilently() {
        if (!gate.allows(interactive = false)) {
            gate.stop()
            return
        }
        authorize(interactive = false)
    }

    /**
     * Pushes the token left by the previous run before the silent refresh
     * answers. `python()` waits for CPython to start, so this can run while
     * the backend is still booting: the first library request finds a token
     * instead of waiting for one (P-cold-start-2). Never prompts.
     */
    fun pushCachedToken() {
        val prefs = activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val token = prefs.getString(KEY_TOKEN, null) ?: return
        val expires = prefs.getString(KEY_EXPIRES, null)?.toDoubleOrNull() ?: return
        // Un token vencido no sirve para nada: se borra en vez de quedar guardado.
        if (expires * 1000 <= System.currentTimeMillis()) {
            forgetCachedToken(activity)
            return
        }
        thread { gate.commit(interactive = false) { python("set_token", token, expires, false, true) } }
    }

    fun onResume() {
        if (!gate.allows(interactive = false)) {
            gate.stop()
            return
        }
        val age = SystemClock.elapsedRealtime() - lastPushAt
        if (lastPushAt > 0 && age > RESUME_REFRESH_MS) {
            Log.i(TAG, "token pushed ${age / 60_000} min ago: refreshing silently")
            refreshSilently()
        }
    }

    /** Handles the consent screen's result. Returns true if it was ours. */
    @Suppress("DEPRECATION")
    fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?): Boolean {
        if (requestCode != REQUEST_DRIVE_AUTH) return false
        if (resultCode != Activity.RESULT_OK) {
            // The user closed the consent screen (RESULT_CANCELED) or it failed
            // before returning anything: for the UI that is a cancel.
            Log.i(TAG, "consent screen closed: resultCode=$resultCode")
            reportCancelled()
            return true
        }
        try {
            push(
                Identity.getAuthorizationClient(activity)
                    .getAuthorizationResultFromIntent(data),
                interactive = true,
            )
        } catch (e: Exception) {
            failed("${e.javaClass.simpleName}: ${e.message}")
        }
        return true
    }

    /** Cancels the pending timer: the Activity (and its Handler) is going away. */
    fun onDestroy() {
        main.removeCallbacksAndMessages(null)
        gate.stop()
    }

    // ------------------------------------------------------------------ internals

    @Suppress("DEPRECATION")
    private fun authorize(interactive: Boolean) {
        val request = AuthorizationRequest.builder()
            .setRequestedScopes(listOf(Scope(DRIVE_FILE)))
            .build()
        Identity.getAuthorizationClient(activity).authorize(request)
            .addOnSuccessListener { result ->
                // A request that was already in flight when the user
                // disconnected: its answer must not push or prompt anything.
                if (!gate.allows(interactive)) {
                    Log.i(TAG, "silent refresh answered after disconnect: dropped")
                    gate.stop()
                    return@addOnSuccessListener
                }
                if (result.hasResolution()) {
                    if (!interactive) {
                        Log.w(TAG, "silent refresh needs consent: not prompting")
                        return@addOnSuccessListener
                    }
                    Log.i(TAG, "consent screen required (interactive)")
                    try {
                        activity.startIntentSenderForResult(
                            result.pendingIntent!!.intentSender, REQUEST_DRIVE_AUTH,
                            null, 0, 0, 0, null,
                        )
                    } catch (e: Exception) {
                        failed("${e.javaClass.simpleName}: ${e.message}")
                    }
                } else {
                    // The grant is already there: no UI at all (measured at
                    // 87-131 ms after a force-stop on the Pixel).
                    push(result, interactive)
                }
            }
            .addOnFailureListener { e -> failed("${e.javaClass.simpleName}: ${e.message}") }
    }

    /** Hands an access token to Python, on a background thread. */
    private fun push(result: AuthorizationResult, interactive: Boolean) {
        val token = result.accessToken
        if (token == null) {
            failed("authorized without an access token " +
                "(granted=${result.grantedScopes})")
            return
        }
        // AuthorizationResult carries no expiry. Google access tokens last
        // 3600 s; 3300 keeps a 5 min margin so a request never rides one that
        // dies mid-flight.
        val expiresAt = System.currentTimeMillis() / 1000.0 + TOKEN_TTL_S
        thread {
            // The flag is read again before each irreversible step: a
            // disconnect can land between the push and the cache write.
            var pushed = false
            gate.commit(interactive) {
                // Last argument: Python re-checks the flag itself and drops a
                // silent token if the disconnect won the race with this call.
                pushed = python("set_token", token, expiresAt, interactive, !interactive)
            }
            if (!pushed) return@thread
            val cached = gate.commit(interactive) {
                activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                    .putString(KEY_TOKEN, token)
                    .putString(KEY_EXPIRES, expiresAt.toString())
                    .apply()
                lastPushAt = SystemClock.elapsedRealtime()
            }
            if (cached) main.post { gate.arm(REFRESH_AFTER_MS) }
        }
    }

    private fun failed(message: String) {
        Log.e(TAG, "sign-in failed: $message")
        thread { python("connect_failed", message, false) }
    }

    private fun reportCancelled() {
        thread { python("connect_failed", "", true) }
    }

    /**
     * Calls one of the module-level functions of `backend.app.cloud.android`.
     *
     * `Backend.setUp` starts CPython on its own thread, so a call arriving
     * before then waits instead of failing. Returns false if Python never came
     * up or the call threw: the caller decides what to do about it.
     */
    private fun python(function: String, vararg args: Any): Boolean {
        return try {
            waitForPython()
            Python.getInstance().getModule(PY_MODULE).callAttr(function, *args)
            true
        } catch (e: Exception) {
            Log.e(TAG, "$function did not reach Python", e)
            false
        }
    }

    private fun waitForPython() {
        val deadline = SystemClock.elapsedRealtime() + 60_000
        while (!Python.isStarted()) {
            if (SystemClock.elapsedRealtime() > deadline) error("Python did not start in 60 s")
            Thread.sleep(100)
        }
    }

    private fun thread(block: () -> Unit) {
        Thread(block, "spitifo-drive-auth").apply { isDaemon = true }.start()
    }

    companion object {
        const val TAG = "Spitifo"

        /** Private cache of the last access token, for the next cold start. */
        private const val PREFS = "spitifo-drive-token"
        private const val KEY_TOKEN = "access_token"

        /** Sin Drive conectado, el token de la ultima sesion no se conserva. */
        fun forgetCachedToken(context: Context) {
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().clear().apply()
        }
        private const val KEY_EXPIRES = "expires_at"

        /**
         * The persisted "Google connected" flag lives in the backend's
         * `storage.json`. Reading it here — instead of asking Python through
         * Chaquopy — lets startup begin before the backend is ready and keeps
         * the flag in sync when the user disconnects from the UI.
         */
        fun persistedConnected(app: Context): Boolean {
            return try {
                val storage = File(app.filesDir, ".local/share/spitifo/storage.json")
                if (!storage.isFile) return false
                JSONObject(storage.readText()).optBoolean("google_connected", false)
            } catch (e: Exception) {
                false
            }
        }

        /** Request code for the consent screen (permissions use 1). */
        const val REQUEST_DRIVE_AUTH = 2

        const val PY_MODULE = "backend.app.cloud.android"
        const val DRIVE_FILE = "https://www.googleapis.com/auth/drive.file"

        /** What is left of the token's 3600 s when Python stores it. */
        const val TOKEN_TTL_S = 3300.0

        /** Scheduled refresh: 50 min, with the token still good for ~5 more. */
        const val REFRESH_AFTER_MS = 50 * 60 * 1000L

        /** onResume refresh threshold; the timer covers shorter gaps. */
        const val RESUME_REFRESH_MS = 45 * 60 * 1000L
    }
}
