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

/**
 * Brakes the FORCED silent refresh that follows a Drive 401: at most one in
 * flight, and at most [maxPerWindow] starts per [windowMs]. Python applies the
 * same limit on its side; this is the second lock, so a Drive that keeps
 * rejecting whatever Google hands out can never turn into a refresh loop.
 *
 * Pure Kotlin (JVM-testable): the clock is injected.
 */
class ForcedRefreshLimiter(
    private val maxPerWindow: Int = 3,
    private val windowMs: Long = 60_000L,
    private val now: () -> Long,
) {
    enum class Verdict { START, RUNNING, TOO_MANY }

    private val starts = ArrayDeque<Long>()
    private var running = false

    /** START: go ahead (call [finish] when done). RUNNING: one is already on its way. */
    @Synchronized
    fun request(): Verdict {
        if (running) return Verdict.RUNNING
        val t = now()
        while (starts.isNotEmpty() && t - starts.first() >= windowMs) starts.removeFirst()
        if (starts.size >= maxPerWindow) return Verdict.TOO_MANY
        starts.addLast(t)
        running = true
        return Verdict.START
    }

    @Synchronized
    fun finish() {
        running = false
    }
}

/**
 * Access tokens the backend already got a 401 for. Google's cache can hand the
 * same string back; pushing it again would only repeat the 401, so it is dropped.
 */
class RejectedTokens(private val max: Int = 8) {
    private val tokens = ArrayDeque<String>()

    @Synchronized
    fun add(token: String) {
        if (token in tokens) return
        tokens.addLast(token)
        while (tokens.size > max) tokens.removeFirst()
    }

    @Synchronized
    fun contains(token: String): Boolean = token in tokens
}
