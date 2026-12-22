package dev.spitifo

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.BroadcastReceiver
import android.app.AlertDialog
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.ValueCallback
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import com.chaquo.python.Python

/**
 * The whole UI: a full-screen WebView pointed at the embedded backend.
 *
 * The React app, the API and the audio all come from 127.0.0.1, so there is no
 * native UI to keep in sync with the web one: whatever the desktop shell shows
 * (which runs the same backend) is what shows here.
 *
 * `singleTask` so a shared link does not stack a second window on top of a
 * running one; the new intent arrives through [onNewIntent].
 */
class MainActivity : ComponentActivity() {

    private val backend: Backend get() = (application as SpitifoApp).backend

    /**
     * Google Drive sign-in, which needs an Activity for the consent screen.
     * See [DriveAuth]: the token itself goes to Python, not to the WebView.
     */
    private val driveAuth by lazy { DriveAuth(this) }

    private var web: WebView? = null

    private val updater: UpdateInstaller get() = (application as SpitifoApp).updater

    /**
     * Selector de archivos de la WebView: <input type=file> (la foto y las
     * cookies de YouTube en Ajustes) no hace nada sin onShowFileChooser. El
     * documento llega como content Uri, asi que no hacen falta permisos nuevos.
     */
    private var filePathCallback: ValueCallback<Array<Uri>>? = null

    private val fileChooser: ActivityResultLauncher<String> =
        registerForActivityResult(ActivityResultContracts.GetContent()) { uri: Uri? ->
            // Siempre se contesta: sin respuesta la WebView se queda colgada.
            val cb = filePathCallback
            filePathCallback = null
            cb?.onReceiveValue(uri?.let { arrayOf(it) })
        }

    /**
     * The playback service forwards notification and headset buttons here for
     * as long as this Activity is alive. The stub is evaluated on the main
     * thread against the WebView that is currently mounted (null = dropped).
     */
    private val mediaReceiver: (String, Double?) -> Unit = { action, time ->
        dispatchMediaAction(action, time)
    }

    /**
     * Real screen-off, not just this Activity being covered: `document.
     * visibilityState` alone cannot tell the two apart (ADR for
     * battery-background round 4). The page gates timers, rAF loops and
     * pollers on this, through `window.spitifo-screen`; audio keeps playing
     * either way, this never touches the WebView itself.
     */
    private var screenReceiver: BroadcastReceiver? = null

    /** The element the page asked to show full screen, while there is one. */
    private var fullscreenView: View? = null
    private var fullscreenCallback: WebChromeClient.CustomViewCallback? = null
    private var pendingShare: String? = null

    /**
     * What a widget asked for when it had to open the app (carry on, put the
     * last song on again, or mix Me gusta). The page takes it once its media bridge is up, through
     * `takeMediaCommand`, which runs on a WebView thread: hence atomic.
     */
    private val pendingMediaCommand = java.util.concurrent.atomic.AtomicReference<String?>(null)
    /** True once the launch intent's widget command was consumed (saved across recreations). */
    private var widgetCommandConsumed = false
    /** True when the startup refresh was already started from onCreate. */
    private var tokenRefreshStarted = false

    private val listener = object : Backend.Listener {
        override fun onReady(port: Int) {
            showUi(port)
            // Fallback for an upgrade where the native flag is not set yet:
            // normally onCreate already started the refresh (P-cold-start-2).
            if (!tokenRefreshStarted) refreshDriveTokenIfConnected()
        }

        override fun onFailed(message: String) = showStatus(message)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        Log.i(TAG, "onCreate")
        // Opened again after an in-app update: the "toca para abrirla" notice is done.
        UpdateRelauncher.cancelNotice(this)
        // Predictive back (Android 13+): the system draws the previous screen
        // while the finger drags from the edge. Full screen first, then web
        // history, then leave. Leaving sends the task to the background, like
        // Home, instead of finishing: the music lives in the WebView, and
        // finish() destroyed it and stopped playback.
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                val view = web
                when {
                    fullscreenView != null -> hideFullscreen()
                    view != null && view.canGoBack() -> view.goBack()
                    else -> moveTaskToBack(true)
                }
            }
        })
        // Until the page reports its theme (setBars), match the system mode so
        // the bars never flash the wallpaper colour while the backend starts.
        val night = resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK ==
            Configuration.UI_MODE_NIGHT_YES
        applyBars(if (night) BAR_DARK else BAR_LIGHT, !night)
        // Best effort, and never blocking: notifications only change whether the
        // download notification is visible, and the media permissions only
        // change whether files left in Music/Spitifo by an earlier install can
        // be listed. Everything has to keep working when they are denied.
        requestOptionalPermissions()
        pendingShare = shareUrl(intent)
        // A recreated Activity (rotation, or the system bringing the task back
        // after a process death) receives the original intent again; its
        // widget command was already handled and must not run twice.
        if (savedInstanceState != null) {
            widgetCommandConsumed = savedInstanceState.getBoolean(KEY_WIDGET_COMMAND_CONSUMED)
        }
        takeWidgetCommand(intent, replayed = savedInstanceState != null || widgetCommandConsumed)
        if (pendingShare != null) Log.i(TAG, "shared link: $pendingShare")
        showStatus("Starting…")
        // Drive's silent refresh starts HERE, in parallel with Python boot,
        // driven by the persisted flag read natively. The old path waited for
        // onReady plus a Chaquopy round trip and could hand the first library
        // request a 5 s token wait (P-cold-start-2).
        val auth = driveAuth
        if (DriveAuth.persistedConnected(applicationContext)) {
            tokenRefreshStarted = true
            Thread({
                auth.pushCachedToken()
                runOnUiThread { auth.refreshSilently() }
            }, "spitifo-drive-startup").apply { isDaemon = true }.start()
        } else {
            DriveAuth.forgetCachedToken(applicationContext)
        }
        updater.sink = { phase, progress, error -> dispatchUpdate(phase, progress, error) }
        backend.addListener(listener)
        MediaActionRelay.register(mediaReceiver)
        registerScreenReceiver()
    }

    override fun onResume() {
        super.onResume()
        // Back from the "install unknown apps" screen: carry on with the update.
        updater.onAppResumed()
        // Coming back from the background can mean the token aged out while the
        // app was not running: DriveAuth refreshes only if it is old enough.
        driveAuth.onResume()
    }

    override fun onPause() {
        updater.onAppPaused()
        super.onPause()
    }

    @Deprecated("Deprecated in Java")
    @Suppress("DEPRECATION")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        driveAuth.onActivityResult(requestCode, resultCode, data)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        // A running page picks the command up straight away; a page still
        // loading takes it when its media bridge binds.
        if (takeWidgetCommand(intent)) MediaActionRelay.dispatch("launch")
        // Deliberately no setIntent: the share has been consumed here, and
        // keeping it around would replay the search on an Activity recreation.
        val share = shareUrl(intent) ?: return
        Log.i(TAG, "shared link while running: $share")
        val view = web
        val port = backend.port
        if (view != null && port > 0) {
            view.loadUrl(backend.url(port, share, isYouTube(share)))
        } else {
            pendingShare = share
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putBoolean(KEY_WIDGET_COMMAND_CONSUMED, widgetCommandConsumed)
    }

    override fun onDestroy() {
        hideFullscreen()
        networkCallback?.let { callback ->
            (getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager)
                ?.unregisterNetworkCallback(callback)
        }
        networkCallback = null
        updater.sink = null
        backend.removeListener(listener)
        driveAuth.onDestroy()
        val view = web
        if (view != null) {
            (view.parent as? ViewGroup)?.removeView(view)
            view.destroy()
            web = null
        }
        MediaActionRelay.unregister(mediaReceiver)
        screenReceiver?.let { unregisterReceiver(it) }
        screenReceiver = null
        // The audio dies with the WebView, so the notification must not outlive
        // it. The widgets keep the last track, in "closed".
        PlaybackService.clear(this, keepLast = true)
        super.onDestroy()
    }

    // ------------------------------------------------------- google drive auth

    /**
     * The page asks for the native Drive sign-in.
     *
     * Only the 127.0.0.1 page the shell loads can reach this: it is the only
     * origin the WebView ever has (see `shouldOverrideUrlLoading`), and the
     * interface is added after the backend is up, so nothing else can be
     * showing.
     *
     * Public on purpose: the WebView bridge reflects on it, and it only sees
     * public classes and methods.
     */
    inner class AndroidBridge {
        /**
         * R2: the page needs to know whether the active link is Wi-Fi, mobile
         * data or roaming before starting downloads. The native
         * ConnectivityManager is the only reliable source for "roaming" on
         * Android; navigator.connection cannot tell. `none` means offline.
         */
        @JavascriptInterface
        fun connectionType(): String = this@MainActivity.connectionType()

        @JavascriptInterface
        fun connectDrive() {
            // JavascriptInterfaces are called on the WebView's own thread; the
            // consent screen and the Activity lifecycle belong to the UI one.
            runOnUiThread { driveAuth.connect() }
        }

        /**
         * Update from the app's own GitHub release (frontend/src/update/bridge.js).
         * Returns at once: progress and errors come back as `spitifo:update`.
         * [UpdateInstaller] refuses any URL that is not a release download of
         * this repository, so the page is not trusted to pick the source.
         */
        @JavascriptInterface
        fun installUpdate(url: String, sha256: String, version: String) {
            updater.install(url, sha256, version)
        }

        /** One media snapshot from the page. position and duration are seconds. */
        @JavascriptInterface
        fun mediaUpdate(json: String) {
            // Same thread rule: starting the service and touching its session
            // is not thread-safe, so hop to the UI thread first.
            runOnUiThread { PlaybackService.update(this@MainActivity, json) }
        }

        /** The widget's command that opened the app, once; "" when none. */
        @JavascriptInterface
        fun takeMediaCommand(): String = pendingMediaCommand.getAndSet(null) ?: ""

        /**
         * The last songs that played, newest first, as a JSON array of the
         * page's own tracks (frontend/src/player/androidRecent.js).
         */
        @JavascriptInterface
        fun recentTracks(): String = PlayerWidgets.recentTracks(this@MainActivity)

        /** A JSON array with the ids of the songs the library no longer has. */
        @JavascriptInterface
        fun forgetTracks(json: String) = PlayerWidgets.forgetTracks(this@MainActivity, json)

        /** The page has no track left: remove the notification entirely. */
        @JavascriptInterface
        fun mediaClear() {
            runOnUiThread { PlaybackService.clear(this@MainActivity) }
        }

        /**
         * The page's theme colour for the status and navigation bars, and
         * whether that colour is light (dark icons). The WebView ignores
         * `theme-color`, so without this the bars take the wallpaper colour.
         */
        @JavascriptInterface
        fun setBars(color: String, light: Boolean) {
            val parsed = runCatching { Color.parseColor(color) }.getOrNull() ?: return
            runOnUiThread { applyBars(parsed, light) }
        }

        /**
         * The WebView has no navigator.share, so the page builds the final text
         * and hands it over here. Android draws the chooser; the app draws
         * nothing of it. Kept as plain text/plain so every share target that
         * accepts text shows up.
         */
        @JavascriptInterface
        fun share(text: String) {
            val intent = Intent(Intent.ACTION_SEND).apply {
                type = "text/plain"
                putExtra(Intent.EXTRA_TEXT, text)
            }
            runOnUiThread {
                try {
                    startActivity(Intent.createChooser(intent, "Compartir"))
                } catch (e: ActivityNotFoundException) {
                    Log.w(TAG, "no activity can share text", e)
                }
            }
        }

        /**
         * Discrete confirmation only (shared/haptics.js): 0 = confirm (heart,
         * a sheet or row settling, a finished download), 1 = detent (the
         * scrubber crossing a whole minute). The system's own feedback is used
         * so the user's accessibility settings are respected.
         */
        @JavascriptInterface
        fun haptic(kind: Int) {
            runOnUiThread {
                val constant = if (kind == 1) {
                    HapticFeedbackConstants.VIRTUAL_KEY
                } else {
                    HapticFeedbackConstants.CONFIRM
                }
                web?.performHapticFeedback(constant)
            }
        }
    }

    /**
     * `spitifo:update`, the same event the Windows shell's status turns into
     * (frontend/src/update/bridge.js). Phase and error are internal constants
     * and progress is a number, so nothing needs escaping.
     */
    private fun dispatchUpdate(phase: String, progress: Double, error: String?) {
        val detail = StringBuilder("{phase:'$phase',progress:$progress")
        if (error != null) detail.append(",error:'$error'")
        detail.append("}")
        runOnUiThread {
            web?.evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('spitifo:update',{detail:$detail}))", null,
            )
        }
    }

    /** The active transport as a string the JS side understands. */
    private fun connectionType(): String {
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            ?: return "none"
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            val net = cm.activeNetwork ?: return "none"
            val caps = cm.getNetworkCapabilities(net) ?: return "none"
            return when {
                caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) ->
                    if (caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_ROAMING))
                        "cellular" else "roaming"
                else -> "other"
            }
        }
        @Suppress("DEPRECATION")
        val info = cm.activeNetworkInfo ?: return "none"
        @Suppress("DEPRECATION")
        return when (info.type) {
            ConnectivityManager.TYPE_WIFI -> "wifi"
            ConnectivityManager.TYPE_MOBILE ->
                if (info.isRoaming) "roaming" else "cellular"
            ConnectivityManager.TYPE_ETHERNET -> "ethernet"
            else -> "other"
        }
    }

    /** Tell the page when the link changes so the download queue can resume. */
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    private fun watchNetwork() {
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            ?: return
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) = notifyNetwork()
            override fun onLost(network: Network) = notifyNetwork()
            override fun onCapabilitiesChanged(
                network: Network, capabilities: NetworkCapabilities,
            ) = notifyNetwork()
        }
        // On the main thread: without a Handler the callbacks run on
        // ConnectivityThread, and `evaluateJavascript` there kills the app
        // ("All WebView methods must be called on the same thread"), which the
        // first callback does right at launch.
        cm.registerDefaultNetworkCallback(cb, Handler(Looper.getMainLooper()))
        networkCallback = cb
    }

    private fun notifyNetwork() {
        val view = web ?: return
        val type = connectionType()
        val online = type != "none"
        view.evaluateJavascript(
            "window.dispatchEvent(new CustomEvent('spitifo-network'," +
                "{detail:{type:'$type',online:$online}}))", null,
        )
    }

    /** Paints both system bars one colour and picks icons that read on it. */
    private fun applyBars(color: Int, light: Boolean) {
        window.statusBarColor = color
        window.navigationBarColor = color
        val mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or
            WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
        // Through decorView, not window.insetsController: in onCreate, before
        // any content view, PhoneWindow.getInsetsController throws a
        // NullPointerException, while decorView creates the decor first.
        window.decorView.windowInsetsController?.setSystemBarsAppearance(if (light) mask else 0, mask)
    }

    /**
     * A button from the notification, a headset or the lock screen reaches the
     * engine through a DOM event, the same channel the browser uses. Actions
     * are internal constants and `time` is a number we generated, so neither
     * needs escaping before going into the script.
     */
    private fun dispatchMediaAction(action: String, time: Double?) {
        val view = web ?: return
        val detail = if (time != null) "{action:'$action',time:$time}" else "{action:'$action'}"
        view.evaluateJavascript(
            "window.dispatchEvent(new CustomEvent('spitifo-media',{detail:$detail}))", null,
        )
    }

    /**
     * ACTION_SCREEN_OFF/ON cannot be declared in the manifest (protected,
     * implicit-only broadcasts): a context-registered receiver is the only way
     * to see them. Registered for as long as the Activity is alive, same as
     * [mediaReceiver].
     */
    private fun registerScreenReceiver() {
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                dispatchScreenState(intent.action != Intent.ACTION_SCREEN_OFF)
            }
        }
        registerReceiver(
            receiver,
            IntentFilter().apply {
                addAction(Intent.ACTION_SCREEN_OFF)
                addAction(Intent.ACTION_SCREEN_ON)
            },
        )
        screenReceiver = receiver
    }

    /**
     * Tells the page whether the physical display is on, so it can stop
     * timers, rAF loops and pollers while it is off without pausing the
     * WebView itself (the `<audio>` element lives there and must keep
     * playing). See `frontend/src/shared/screenState.js`.
     */
    private fun dispatchScreenState(on: Boolean) {
        val view = web ?: return
        view.evaluateJavascript(
            "window.dispatchEvent(new CustomEvent('spitifo-screen',{detail:{on:$on}}))", null,
        )
    }

    /**
     * On startup the grant is usually already there, so this is the silent path
     * (ADR 0002, section 2: sign-in survives a restart with no user action).
     *
     * Fallback used when onCreate could not read the native flag (an upgrade
     * from a build that did not write it). Asks Python whether a Google account
     * is connected, then refreshes in silence. Never on the main thread:
     * Chaquopy can take a moment and the first frame must not wait for it.
     */
    private fun refreshDriveTokenIfConnected() {
        Thread({
            val connected = try {
                Python.getInstance().getModule(DRIVE_AUTH_MODULE)
                    .callAttr("is_google_connected").toJava(Boolean::class.java) ?: false
            } catch (e: Exception) {
                Log.w(TAG, "could not ask Python about Drive", e)
                false
            }
            if (connected) runOnUiThread { driveAuth.refreshSilently() }
        }, "spitifo-drive-startup").apply { isDaemon = true }.start()
    }

    // ------------------------------------------------------------------- ui

    private fun showStatus(message: String) {
        setContentView(TextView(this).apply {
            text = message
            textSize = 18f
            gravity = Gravity.CENTER
        })
    }

    /**
     * Puts the page's full screen element above everything, hides the system
     * bars (they come back with a swipe from the edge) and turns the screen to
     * landscape, which is what a 16:9 video wants. Undone by [hideFullscreen].
     */
    private fun showFullscreen(view: View, callback: WebChromeClient.CustomViewCallback) {
        if (fullscreenView != null) {
            callback.onCustomViewHidden()
            return
        }
        fullscreenView = view
        fullscreenCallback = callback
        (window.decorView as ViewGroup).addView(
            view,
            ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT),
        )
        window.attributes = window.attributes.apply {
            layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
        }
        window.insetsController?.apply {
            systemBarsBehavior = WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            hide(WindowInsets.Type.systemBars())
        }
        requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
    }

    private fun hideFullscreen() {
        val view = fullscreenView ?: return
        fullscreenView = null
        (view.parent as? ViewGroup)?.removeView(view)
        fullscreenCallback?.onCustomViewHidden()
        fullscreenCallback = null
        window.insetsController?.show(WindowInsets.Type.systemBars())
        window.attributes = window.attributes.apply {
            layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_DEFAULT
        }
        requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
    }

    private fun showUi(port: Int) {
        if (web != null) return
        Log.i(TAG, "showing the UI on port $port")
        val view = WebView(this).apply {
            // Transparent until the page paints: the theme's ground shows
            // through instead of the WebView's default white flash.
            setBackgroundColor(Color.TRANSPARENT)
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            // The library auto-advances to the next track on `ended`, which
            // means calling audio.play() with no user gesture. Android WebView
            // blocks exactly that by default, so the next track would silently
            // never start.
            settings.mediaPlaybackRequiresUserGesture = false
            // The typographic scale is in rem, so the system font size has to
            // reach the WebView: textZoom is the only setting that does it.
            // 100 is the default; 130/160 are the sizes we check the UI at.
            settings.textZoom = (resources.configuration.fontScale * 100).toInt()
                .coerceIn(MIN_TEXT_ZOOM, MAX_TEXT_ZOOM)
            // No Material glow when a list reaches its end: the page handles
            // over-scroll itself (and pull-to-refresh where it means something).
            setOverScrollMode(View.OVER_SCROLL_NEVER)
            // The Drive sign-in needs a native Activity: the page asks for it
            // through this interface instead of a link (see DriveAuth).
            addJavascriptInterface(AndroidBridge(), "SpitifoAndroid")
            // Without these two callbacks a WebView cannot go full screen at all:
            // the Fullscreen API reports itself as unavailable and the video
            // controls drop their full screen button.
            webChromeClient = object : WebChromeClient() {
                override fun onShowCustomView(view: View, callback: CustomViewCallback) {
                    showFullscreen(view, callback)
                }

                override fun onHideCustomView() = hideFullscreen()

                override fun onShowFileChooser(
                    view: WebView,
                    callback: ValueCallback<Array<Uri>>,
                    params: WebChromeClient.FileChooserParams,
                ): Boolean {
                    // Un selector nuevo cancela el anterior y lo despierta con null.
                    filePathCallback?.onReceiveValue(null)
                    filePathCallback = callback
                    val accept = params.acceptTypes.firstOrNull()
                    val mime = accept?.takeIf { it.contains("/") && it.length < 100 } ?: "*/*"
                    try {
                        fileChooser.launch(mime)
                    } catch (e: Exception) {
                        Log.w(TAG, "file chooser failed", e)
                        filePathCallback = null
                        callback.onReceiveValue(null)
                    }
                    return true
                }
            }
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(
                    view: WebView,
                    request: WebResourceRequest,
                ): Boolean {
                    val url: Uri = request.url
                    // The app is loopback-only; everything else is a track page
                    // the user opened on purpose and belongs in the browser.
                    return when {
                        url.host == "127.0.0.1" || url.host == "localhost" -> false
                        url.scheme == "http" || url.scheme == "https" -> {
                            try {
                                startActivity(Intent(Intent.ACTION_VIEW, url))
                            } catch (e: Exception) {
                                Log.w(TAG, "no activity can open $url", e)
                            }
                            true
                        }
                        else -> false
                    }
                }
            }
        }
        setContentView(view)
        web = view
        watchNetwork()
        val share = pendingShare
        pendingShare = null
        // One load: the backend trades the token for the session cookie and
        // keeps `q`, so the shared search runs on boot.
        view.loadUrl(backend.url(port, share, share != null && isYouTube(share)))
    }

    // -------------------------------------------------------- share target

    /**
     * Keeps a widget's launch command; true when the intent carried a new one.
     * A replayed launch (saved state or Recents) is ignored, and the command
     * is consumed so a later recreation cannot run it again.
     */
    private fun takeWidgetCommand(intent: Intent?, replayed: Boolean = false): Boolean {
        val fromHistory =
            (intent?.flags ?: 0) and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0
        val command = MediaControls.widgetCommand(
            intent?.getStringExtra(MediaControls.EXTRA_COMMAND),
            replayed = replayed,
            fromHistory = fromHistory,
        ) ?: return false
        widgetCommandConsumed = true
        intent?.removeExtra(MediaControls.EXTRA_COMMAND)
        pendingMediaCommand.set(command)
        return true
    }

    /** The first http(s) URL in an ACTION_SEND text, or null for any other call. */
    private fun shareUrl(intent: Intent?): String? {
        if (intent?.action != Intent.ACTION_SEND) return null
        if (intent.type?.startsWith("text/") != true) return null
        val text = intent.getStringExtra(Intent.EXTRA_TEXT)?.trim() ?: return null
        return URL_PATTERN.find(text)?.value
    }

    private fun isYouTube(url: String): Boolean = YOUTUBE_PATTERN.matches(url)

    /**
     * R2-install-g: ya habia pedido estos permisos en onCreate sin avisar. Con
     * algo pendiente, una tarjeta explica el porque antes del dialogo del
     * sistema, con salida ("Ahora no"); con todo ya concedido no cambia nada
     * (ni tarjeta ni dialogo).
     */
    private fun requestOptionalPermissions() {
        val wanted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            listOf(Manifest.permission.POST_NOTIFICATIONS, Manifest.permission.READ_MEDIA_AUDIO)
        } else {
            listOf(Manifest.permission.READ_EXTERNAL_STORAGE)
        }
        val missing = wanted.filter {
            checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED
        }
        if (missing.isEmpty()) return
        // "Ahora no" se respeta una semana: no se insiste en cada arranque.
        val prefs = getSharedPreferences(PERMISSION_PREFS, MODE_PRIVATE)
        val declinedAt = prefs.getLong(PERMISSION_DECLINED_AT, 0L)
        if (System.currentTimeMillis() - declinedAt < PERMISSION_RETRY_MS) return
        AlertDialog.Builder(this)
            .setMessage(
                "spitifo necesita ver tu carpeta de música para mostrar lo que " +
                    "descargas, y avisarte mientras una descarga está en curso.",
            )
            .setNegativeButton("Ahora no") { _, _ ->
                prefs.edit().putLong(PERMISSION_DECLINED_AT, System.currentTimeMillis()).apply()
            }
            .setPositiveButton("Continuar") { _, _ ->
                requestPermissions(missing.toTypedArray(), PERMISSIONS_REQUEST)
            }
            .setCancelable(true)
            .show()
    }

    private companion object {
        const val PERMISSION_PREFS = "spitifo_permissions"
        const val PERMISSION_DECLINED_AT = "declined_at"
        const val PERMISSION_RETRY_MS = 7L * 24 * 60 * 60 * 1000
        const val KEY_WIDGET_COMMAND_CONSUMED = "dev.spitifo.widget.command.consumed"
        const val TAG = "Spitifo"
        const val PERMISSIONS_REQUEST = 1
        /** Bounds for the system font scale mirrored into WebView textZoom. */
        const val MIN_TEXT_ZOOM = 50
        const val MAX_TEXT_ZOOM = 200

        /** THEME_COLOR in frontend/src/shared/theme.js: the page grounds. */
        const val BAR_DARK = 0xFF0E0E18.toInt()
        const val BAR_LIGHT = 0xFFF5F5FA.toInt()

        /** The Python module the native Drive bridge talks to (and its flag). */
        const val DRIVE_AUTH_MODULE = "backend.app.cloud.android"

        /** YouTube shares "Title https://youtu.be/xyz": the URL is the search. */
        val URL_PATTERN = Regex("""https?://\S+""")

        // Same host rule as YT_URL in frontend/src/download/constants.js: a
        // YouTube link is only searchable as YouTube (iTunes cannot search a
        // URL), and the boot path in download/useSearchRun.js does not switch
        // modes on its own.
        val YOUTUBE_PATTERN = Regex(
            """^https?://(www\.|m\.|music\.)?(youtube\.com|youtu\.be)/\S+$""",
            RegexOption.IGNORE_CASE,
        )
    }
}
