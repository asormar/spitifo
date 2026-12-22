package dev.spitifo

import android.app.Application
import android.content.res.Configuration
import android.webkit.WebView

/**
 * The process is the backend's lifetime, so it starts here and nowhere else:
 * the server has to outlive Activity recreation and the download service, and
 * it has to be up even if the first thing that happens is a shared link
 * arriving through [MainActivity].
 */
class SpitifoApp : Application() {

    /** Process-wide, created once. See [Backend]. */
    val backend: Backend by lazy { Backend(this) }

    /** Process-wide too: an update outlives the Activity that asked for it. */
    val updater: UpdateInstaller by lazy { UpdateInstaller(this) }

    override fun onCreate() {
        super.onCreate()
        // Only in a build made for measuring (docs/performance.md).
        if (BuildConfig.INSPECTABLE) WebView.setWebContentsDebuggingEnabled(true)
        backend.start()
        // A download left behind by a process that died mid-update.
        updater.cleanUp()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        PlayerWidgets.configurationChanged(this, newConfig)
    }
}
