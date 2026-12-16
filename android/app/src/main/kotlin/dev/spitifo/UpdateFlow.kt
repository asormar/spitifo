package dev.spitifo

/**
 * The one update run there can be, and what gets it out of every wait. Pure
 * Kotlin on purpose (no Android classes), so it runs in JVM unit tests;
 * [UpdateInstaller] does the work and reports in here.
 *
 *  - one run at a time: asking again joins it ([begin]), it never starts a
 *    second download over the same file;
 *  - the system's confirmation can only be opened with the app on screen
 *    (Android 10+ drops it silently from the background), so until then it is
 *    held and opened on the next [resumed];
 *  - a confirmation that does not show, or is left without an answer, ends in an
 *    error the page can retry from. Nothing waits forever.
 */
class UpdateFlow(
    /** Runs a block after a delay; a stale one finds [epoch] changed and does nothing. */
    private val after: (delayMs: Long, block: () -> Unit) -> Unit,
    /** `(phase, progress, failure)` to the page. */
    private val emit: (String, Double, UpdateChecks.Failure?) -> Unit,
) {
    private enum class Stage {
        IDLE,
        /** Downloading or verifying: the worker thread ends it. */
        WORKING,
        /** Handed to the system installer, which has not answered yet. */
        COMMITTED,
        /** The confirmation is ready, the app is not on screen. */
        HELD,
        /** The confirmation was opened and nothing came back yet. */
        ASKING,
    }

    private var stage = Stage.IDLE
    private var epoch = 0
    private var foreground = false
    private var covered = false
    private var shows = 0
    private var last = UpdateInstaller.PHASE_DOWNLOAD to 0.0
    private var confirm: (() -> Unit)? = null
    private var release: ((UpdateChecks.Failure?) -> Unit)? = null

    val running: Boolean
        @Synchronized get() = stage != Stage.IDLE

    /**
     * True if the caller has to start the run. False if one is already going:
     * the page (maybe a new one) gets where it stands, and a confirmation that
     * is waiting is brought up again.
     */
    @Synchronized
    fun begin(): Boolean {
        if (stage == Stage.IDLE) {
            enter(Stage.WORKING)
            shows = 0
            progress(UpdateInstaller.PHASE_DOWNLOAD, 0.0)
            return true
        }
        emit(last.first, last.second, null)
        if (foreground && (stage == Stage.HELD || stage == Stage.ASKING)) open()
        return false
    }

    @Synchronized
    fun progress(phase: String, value: Double) {
        if (stage == Stage.IDLE) return
        last = phase to value
        emit(phase, value, null)
    }

    /** The installer has the APK. [release] runs when the run ends, however it ends. */
    @Synchronized
    fun committed(release: (UpdateChecks.Failure?) -> Unit) {
        this.release = release
        enter(Stage.COMMITTED)
        progress(UpdateInstaller.PHASE_INSTALL, 0.0)
        later(STATUS_MS) { end(UpdateChecks.Failure.OTHER) }
    }

    /** The system wants the user to confirm: [show] opens its screen, or throws. */
    @Synchronized
    fun confirmationReady(show: () -> Unit) {
        if (stage == Stage.IDLE) return
        confirm = show
        if (foreground) open() else enter(Stage.HELD)
    }

    @Synchronized
    fun resumed() {
        foreground = true
        if (stage == Stage.HELD) {
            open()
        } else if (stage == Stage.ASKING && covered) {
            // Back without an answer. The answer may still be on its way (the
            // user just pressed "cancel"), so give it a moment first.
            later(ANSWER_MS) {
                if (!foreground) return@later
                if (shows < MAX_SHOWS) open() else end(UpdateChecks.Failure.CANCELLED)
            }
        }
    }

    @Synchronized
    fun paused() {
        foreground = false
        if (stage == Stage.ASKING) covered = true
    }

    /** Over: installed ([failure] null) or not. Safe to call twice. */
    @Synchronized
    fun end(failure: UpdateChecks.Failure?) {
        if (stage == Stage.IDLE) return
        val done = release
        release = null
        confirm = null
        enter(Stage.IDLE)
        done?.invoke(failure)
        if (failure != null) emit(UpdateInstaller.PHASE_ERROR, 0.0, failure)
    }

    private fun open() {
        val show = confirm ?: return
        enter(Stage.ASKING)
        covered = false
        shows++
        try {
            show()
        } catch (e: Exception) {
            end(UpdateChecks.Failure.OTHER)
            return
        }
        progress(UpdateInstaller.PHASE_INSTALL, 0.5)
        // The system can refuse to open it without saying so: if nothing has
        // covered the app by now, it never showed.
        later(SHOW_MS) { if (!covered) end(UpdateChecks.Failure.OTHER) }
    }

    private fun enter(next: Stage) {
        stage = next
        epoch++
    }

    private fun later(delayMs: Long, block: () -> Unit) {
        val mine = epoch
        after(delayMs) { synchronized(this) { if (mine == epoch) block() } }
    }

    companion object {
        /** From commit to the installer's first answer. */
        const val STATUS_MS = 60_000L
        /** From opening the confirmation to it covering the app. */
        const val SHOW_MS = 10_000L
        /** From coming back to the app to giving up on the answer. */
        const val ANSWER_MS = 2_000L
        /** The confirmation is reopened once by itself; then the user decides. */
        const val MAX_SHOWS = 2
    }
}
