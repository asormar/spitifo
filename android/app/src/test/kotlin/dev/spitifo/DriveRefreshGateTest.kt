package dev.spitifo

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * X19: after "Disconnect" (which only clears the persisted flag, with no call
 * into Kotlin) no silent refresh may run, re-arm, push or cache a token.
 * JVM only: [DriveRefreshGate] has no Android classes.
 */
class DriveRefreshGateTest {

    private var connected = true
    private val scheduled = mutableListOf<Pair<Runnable, Long>>()
    private val cancelled = mutableListOf<Runnable>()
    private var refreshes = 0

    private val gate = DriveRefreshGate(
        connected = { connected },
        schedule = { tick, delay -> scheduled += tick to delay },
        unschedule = { cancelled += it },
        refresh = { refreshes++ },
    )

    /** Fires the last scheduled tick, as the Handler would. */
    private fun fire() = scheduled.removeLast().first.run()

    @Test
    fun timerRefreshesWhileConnected() {
        gate.arm(50_000)
        assertTrue(gate.isArmed())
        fire()
        assertEquals(1, refreshes)
        assertFalse(gate.isArmed())
    }

    @Test
    fun timerArmedBeforeDisconnectDoesNotRefreshAfterIt() {
        gate.arm(50_000)
        connected = false
        fire()
        assertEquals(0, refreshes)
        assertFalse(gate.isArmed())
    }

    @Test
    fun armingAfterDisconnectSchedulesNothing() {
        connected = false
        gate.arm(50_000)
        assertTrue(scheduled.isEmpty())
        assertFalse(gate.isArmed())
    }

    @Test
    fun armReplacesThePendingTick() {
        gate.arm(1)
        val first = scheduled.single().first
        gate.arm(2)
        assertEquals(listOf(first), cancelled)
        assertEquals(2, scheduled.size)
    }

    @Test
    fun stopCancelsThePendingTick() {
        gate.arm(50_000)
        val tick = scheduled.single().first
        gate.stop()
        assertEquals(listOf(tick), cancelled)
        assertFalse(gate.isArmed())
    }

    @Test
    fun silentStepsAreGatedByTheFlagInteractiveOnesAreNot() {
        assertTrue(gate.allows(interactive = false))
        connected = false
        assertFalse(gate.allows(interactive = false))
        assertTrue(gate.allows(interactive = true))
    }

    @Test
    fun inFlightRefreshCannotSaveAfterDisconnect() {
        var pushed = false
        var cached = false
        // The request was started while connected; the user disconnects before
        // the push; the second check (the cache) must also see it.
        assertTrue(gate.commit(interactive = false) { pushed = true })
        connected = false
        assertFalse(gate.commit(interactive = false) { cached = true })
        assertTrue(pushed)
        assertFalse(cached)
    }

    @Test
    fun interactiveSignInCommitsWithoutTheFlag() {
        connected = false
        var done = false
        assertTrue(gate.commit(interactive = true) { done = true })
        assertTrue(done)
    }
}
