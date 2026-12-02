package dev.spitifo

/**
 * Decides whether a SILENT Drive token refresh may still run, push or save.
 *
 * "Connected" is the flag the backend persists in `storage.json`
 * ([DriveAuth.persistedConnected]); the Disconnect button clears it from the
 * page, with no call into Kotlin. So nothing here is told about a disconnect:
 * every silent step asks the flag again, at the moment it acts:
 *
 *  - before it starts (startup, onResume, the ~50 min timer);
 *  - when Identity Services answers (a request already in flight);
 *  - right before the token goes to Python and right before it is cached.
 *
 * An interactive sign-in is never gated: it is the user connecting (or
 * switching account) on purpose, and the flag is still false while it runs.
 *
 * Pure Kotlin on purpose (no Android classes), so the JVM unit tests run it
 * without a phone. [DriveAuth] feeds it the Handler and the flag.
 */
class DriveRefreshGate(
    private val connected: () -> Boolean,
    private val schedule: (Runnable, Long) -> Unit,
    private val unschedule: (Runnable) -> Unit,
    private val refresh: () -> Unit,
) {
    /** The pending timer tick, or null when there is none. */
    private var pending: Runnable? = null

    /** May this step go ahead? Interactive always; silent only while connected. */
    fun allows(interactive: Boolean): Boolean = interactive || connected()

    /**
     * Runs [commit] (push to Python, cache the token) only if the step is still
     * allowed. Returns whether it ran. Call it again for every irreversible
     * step: a disconnect can land between any two of them.
     */
    fun commit(interactive: Boolean, commit: () -> Unit): Boolean {
        if (!allows(interactive)) return false
        commit()
        return true
    }

    /** Arms the next silent refresh, replacing the pending one. */
    fun arm(delayMs: Long) {
        stop()
        if (!connected()) return
        val tick = Runnable {
            pending = null
            // The timer outlives a disconnect: it checks again when it fires
            // and neither refreshes nor re-arms if the account is gone.
            if (connected()) refresh()
        }
        pending = tick
        schedule(tick, delayMs)
    }

    /** Cancels the pending timer tick. */
    fun stop() {
        pending?.let(unschedule)
        pending = null
    }

    /** True while a timer tick is waiting. */
    fun isArmed(): Boolean = pending != null
}
