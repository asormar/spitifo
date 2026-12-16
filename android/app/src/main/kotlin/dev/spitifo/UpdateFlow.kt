package dev.spitifo

import java.io.IOException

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
 *  - only the system says how a confirmation ended. Coming back to the app says
 *    nothing: after "update" the install goes on behind it, so it is neither
 *    reopened nor discarded;
 *  - no wait without a way out: a confirmation that does not show ends the run,
 *    and one left without an answer (the user went Home and came back) is
 *    offered to the page again ([UpdateInstaller.PHASE_CONFIRM]), whose
 *    button brings it up through [begin]. Once it has shown, only the system
 *    ends the run: a reopening that does not show is offered again, never
 *    discarded. Deadlines only count while the app is on screen.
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
    /** The confirmation has covered the app at least once in this run. */
    private var shown = false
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
            progress(UpdateInstaller.PHASE_DOWNLOAD, 0.0)
            return true
        }
        emit(last.first, last.second, null)
        if (foreground && (stage == Stage.HELD || stage == Stage.ASKING)) open()
        return false
    }

    /**
     * The body of the worker thread. Whatever it throws, an [Error] too, ends
     * the run: nothing else would, and no new one could start.
     */
    fun work(log: (Throwable) -> Unit, block: () -> Unit) {
        try {
            block()
        } catch (e: Throwable) {
            end(if (e is IOException) UpdateChecks.Failure.NETWORK else UpdateChecks.Failure.OTHER)
            log(e)
        }
    }

    /**
     * Back from the "install unknown apps" screen, [waitedMs] after asking:
     * [resume] the update, or tell the page (still showing the download it asked
     * for) that there is none.
     */
    @Synchronized
    fun backFromPermission(waitedMs: Long, allowed: Boolean, resume: () -> Unit) {
        if (allowed && waitedMs < PENDING_MS) {
            resume()
        } else if (stage == Stage.IDLE) {
            emit(UpdateInstaller.PHASE_ERROR, 0.0, UpdateChecks.Failure.CANCELLED)
        }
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
        if (foreground) awaitStatus()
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
        when (stage) {
            Stage.HELD -> open()
            // A fresh deadline: an answer queued while the app was cached is
            // only delivered now.
            Stage.COMMITTED -> awaitStatus()
            // Back without an answer: the install may well be going on (the
            // user pressed "update"), so nothing is reopened or discarded. An
            // accepted install replaces the app well before CONFIRM_MS; still
            // here by then, the confirmation is waiting (the user went Home),
            // and the page offers it again through begin().
            Stage.ASKING -> if (covered) later(CONFIRM_MS) { offerAgain() }
            Stage.IDLE, Stage.WORKING -> Unit
        }
    }

    @Synchronized
    fun paused() {
        foreground = false
        if (stage == Stage.ASKING) {
            covered = true
            shown = true
        }
        // Drops the running deadline; resumed() starts it again.
        epoch++
    }

    /** Over: installed ([failure] null) or not. Safe to call twice. */
    @Synchronized
    fun end(failure: UpdateChecks.Failure?) {
        if (stage == Stage.IDLE) return
        val done = release
        release = null
        confirm = null
        enter(Stage.IDLE)
        shown = false
        done?.invoke(failure)
        if (failure != null) emit(UpdateInstaller.PHASE_ERROR, 0.0, failure)
    }

    private fun open() {
        val show = confirm ?: return
        enter(Stage.ASKING)
        covered = false
        try {
            show()
        } catch (e: Exception) {
            if (shown) offerAgain() else end(UpdateChecks.Failure.OTHER)
            return
        }
        progress(UpdateInstaller.PHASE_INSTALL, 0.5)
        // The system can refuse to open it without saying so: if nothing has
        // covered the app by now, it never showed. After it has shown once, the
        // session may be installing: it is offered again, never abandoned.
        later(SHOW_MS) {
            if (!covered) {
                if (shown) offerAgain() else end(UpdateChecks.Failure.OTHER)
            }
        }
    }

    /** The page's button for [UpdateInstaller.PHASE_CONFIRM] reopens it through [begin]. */
    private fun offerAgain() = progress(UpdateInstaller.PHASE_CONFIRM, 0.5)

    private fun awaitStatus() = later(STATUS_MS) { end(UpdateChecks.Failure.OTHER) }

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
        /** Back in the app with a confirmation unanswered, to offering it again. */
        const val CONFIRM_MS = 20_000L
        /** How long a request waits for the user to grant "install unknown apps". */
        const val PENDING_MS = 10 * 60_000L
    }
}
