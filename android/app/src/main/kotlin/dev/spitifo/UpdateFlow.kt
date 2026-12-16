package dev.spitifo

import java.io.IOException

/**
 * The one update run there can be, and what gets it out of every wait. Pure
 * Kotlin on purpose (no Android classes), so it runs in JVM unit tests;
 * [UpdateInstaller] does the work and reports in here.
 *
 *  - one run at a time: asking again for the same version joins it ([begin]),
 *    it never starts a second download; asking for another version closes it and
 *    starts that one. Whatever the closed run still reports is ignored;
 *  - the system's confirmation can only be opened with the app on screen
 *    (Android 10+ drops it silently from the background), so until then it is
 *    held and opened on the next [resumed];
 *  - only the system says how a confirmation ended. Coming back to the app says
 *    nothing: after "update" the install goes on behind it, so it is neither
 *    reopened nor discarded;
 *  - no wait without a way out: a confirmation that does not show ends the run,
 *    and one left without an answer (the user went Home and came back) is
 *    offered to the page again ([UpdateInstaller.PHASE_CONFIRM]), whose
 *    button brings it up through [begin]. After [MAX_MISSES] openings in a row
 *    that fail or do not show, the run ends in an error, whose button starts
 *    over. Once the app has left the screen for it, the install may have been
 *    accepted: the run can end, but its session is never discarded. Deadlines
 *    only count while the app is on screen.
 */
class UpdateFlow(
    /** Runs a block after a delay; a stale one finds [epoch] changed and does nothing. */
    private val after: (delayMs: Long, block: () -> Unit) -> Unit,
    /** `(phase, progress, failure)` to the page. */
    private val emit: (String, Double, UpdateChecks.Failure?) -> Unit,
    /** Monotonic milliseconds. */
    private val now: () -> Long = { System.nanoTime() / 1_000_000 },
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
    /** The app has left the screen since the last opening. */
    private var covered = false
    /** It has at some opening of this run: the user may have accepted. */
    private var left = false
    private var openedAt = 0L
    /** When the app was covered, if it was right after the opening. */
    private var coveredAt: Long? = null
    /** The first return from the last opening has been looked at. */
    private var judged = false
    /** Openings in a row that failed or did not show. */
    private var misses = 0
    private var version: String? = null
    private var last = UpdateInstaller.PHASE_DOWNLOAD to 0.0
    private var confirm: (() -> Unit)? = null
    private var release: ((UpdateChecks.Failure?, Boolean) -> Unit)? = null

    /** Identifies the run going on (or the last one). */
    var current = 0
        @Synchronized get
        private set

    val running: Boolean
        @Synchronized get() = stage != Stage.IDLE

    /**
     * The id of the run the caller has to start, or null if one for [version] is
     * already going: the page (maybe a new one) gets where it stands, and a
     * confirmation that is waiting is brought up again. A run for another version
     * is closed, and its session discarded: the user asked for this one.
     */
    @Synchronized
    fun begin(version: String): Int? {
        if (stage != Stage.IDLE && version != this.version) {
            finish(UpdateChecks.Failure.CANCELLED, discard = true)
        }
        if (stage == Stage.IDLE) {
            this.version = version
            current++
            enter(Stage.WORKING)
            progress(UpdateInstaller.PHASE_DOWNLOAD, 0.0)
            return current
        }
        // open() reports where it stands itself: repeating the last state first
        // would make the card jump back for an instant.
        if (foreground && (stage == Stage.HELD || stage == Stage.ASKING)) {
            open()
        } else {
            emit(last.first, last.second, null)
        }
        return null
    }

    @Synchronized
    fun isCurrent(run: Int) = run == current && stage != Stage.IDLE

    /**
     * The body of the worker thread. Whatever it throws, an [Error] too, ends
     * the run: nothing else would, and no new one could start.
     */
    fun work(log: (Throwable) -> Unit, run: Int = current, block: () -> Unit) {
        try {
            block()
        } catch (e: Throwable) {
            end(if (e is IOException) UpdateChecks.Failure.NETWORK else UpdateChecks.Failure.OTHER, run)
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
    fun progress(phase: String, value: Double, run: Int = current) {
        if (!isCurrent(run)) return
        last = phase to value
        emit(phase, value, null)
    }

    /**
     * The installer has the APK. [release] runs when the run ends, however it
     * ends; its second argument says whether the session can be discarded.
     * False, and nothing is kept, if the run was closed in the meantime.
     */
    @Synchronized
    fun committed(run: Int = current, release: (UpdateChecks.Failure?, Boolean) -> Unit): Boolean {
        if (!isCurrent(run)) return false
        this.release = release
        enter(Stage.COMMITTED)
        progress(UpdateInstaller.PHASE_INSTALL, 0.0)
        if (foreground) awaitStatus()
        return true
    }

    /** The system wants the user to confirm: [show] opens its screen, or throws. */
    @Synchronized
    fun confirmationReady(run: Int = current, show: () -> Unit) {
        if (!isCurrent(run)) return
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
            Stage.ASKING -> if (covered) {
                if (!judged) {
                    judged = true
                    // The confirmation covers the app as soon as it is opened and
                    // stays for a while. A later pause (the user went Home) or an
                    // instant return means it never showed.
                    val showed = coveredAt?.let { now() - it >= MIN_UP_MS } == true
                    misses = if (showed) 0 else misses + 1
                }
                later(CONFIRM_MS) { offerOrGiveUp() }
            }
            Stage.IDLE, Stage.WORKING -> Unit
        }
    }

    @Synchronized
    fun paused() {
        foreground = false
        if (stage == Stage.ASKING) {
            if (!covered && now() - openedAt <= COVER_MS) coveredAt = now()
            covered = true
            left = true
        }
        // Drops the running deadline; resumed() starts it again.
        epoch++
    }

    /** Over: installed ([failure] null) or not. Safe to call twice. */
    @Synchronized
    fun end(failure: UpdateChecks.Failure?, run: Int = current) {
        if (!isCurrent(run)) return
        finish(failure, discard = true)
        if (failure != null) emit(UpdateInstaller.PHASE_ERROR, 0.0, failure)
    }

    private fun finish(failure: UpdateChecks.Failure?, discard: Boolean) {
        val done = release
        release = null
        confirm = null
        enter(Stage.IDLE)
        left = false
        misses = 0
        done?.invoke(failure, discard)
    }

    private fun open() {
        val show = confirm ?: return
        enter(Stage.ASKING)
        covered = false
        coveredAt = null
        judged = false
        openedAt = now()
        try {
            show()
        } catch (e: Exception) {
            missed()
            return
        }
        progress(UpdateInstaller.PHASE_INSTALL, 0.5)
        // The system can refuse to open it without saying so: if nothing has
        // covered the app by now, it never showed.
        later(SHOW_MS) { if (!covered) missed() }
    }

    /** The last opening threw or showed nothing. */
    private fun missed() {
        // The app never left the screen for it: there is nothing to wait for.
        if (!left) return end(UpdateChecks.Failure.OTHER)
        misses++
        offerOrGiveUp()
    }

    /**
     * The page's button for [UpdateInstaller.PHASE_CONFIRM] reopens it through
     * [begin]. When that is not working, the run ends so that the page can start
     * over; the session stays, in case it was accepted and is still installing.
     */
    private fun offerOrGiveUp() {
        if (misses < MAX_MISSES) return progress(UpdateInstaller.PHASE_CONFIRM, 0.5)
        finish(UpdateChecks.Failure.OTHER, discard = false)
        emit(UpdateInstaller.PHASE_ERROR, 0.0, UpdateChecks.Failure.OTHER)
    }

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
        /** From opening the confirmation to the pause it causes, which is immediate. */
        const val COVER_MS = 1_000L
        /** A confirmation that leaves sooner than this did not show. */
        const val MIN_UP_MS = 500L
        /** Openings in a row that may fail before the run ends. */
        const val MAX_MISSES = 2
        /**
         * Back in the app with a confirmation unanswered, to offering it again.
         * An accepted install replaces the app within this time; how long that
         * takes has not been measured on a real phone with a release APK (2 s on
         * an emulator), so the margin is wide.
         */
        const val CONFIRM_MS = 45_000L
        /** How long a request waits for the user to grant "install unknown apps". */
        const val PENDING_MS = 10 * 60_000L
    }
}
