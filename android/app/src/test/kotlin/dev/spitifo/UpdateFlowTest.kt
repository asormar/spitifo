package dev.spitifo

import dev.spitifo.UpdateChecks.Failure
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException

/**
 * One update at a time, a confirmation that waits for the app to be on screen,
 * and no wait without a way out. JVM only: [UpdateFlow] has no Android code.
 */
class UpdateFlowTest {

    private var clock = 0L
    private val timers = mutableListOf<Pair<Long, () -> Unit>>()
    private val events = mutableListOf<Triple<String, Double, Failure?>>()
    private val released = mutableListOf<Failure?>()
    private var opened = 0

    private val flow = UpdateFlow(
        after = { delay, block -> timers += (clock + delay) to block },
        emit = { phase, progress, failure -> events += Triple(phase, progress, failure) },
        now = { clock },
    )

    private val v = "0.14.0"

    private fun pass(ms: Long) {
        clock += ms
        val due = timers.filter { it.first <= clock }
        timers.removeAll(due)
        due.forEach { it.second() }
    }

    private fun upToTheInstaller() {
        flow.resumed()
        assertNotNull(flow.begin(v))
        flow.committed { it, _ -> released += it }
    }

    private fun confirmation() = flow.confirmationReady { opened++ }

    private fun errors() = events.mapNotNull { it.third }

    @Test
    fun inTheForegroundTheConfirmationOpensAtOnce() {
        upToTheInstaller()
        confirmation()
        assertEquals(1, opened)
    }

    @Test
    fun inTheBackgroundItWaitsForTheAppToComeBack() {
        upToTheInstaller()
        flow.paused()
        confirmation()
        assertEquals(0, opened)
        // However long the user is away, nothing expires and nothing opens.
        pass(60 * 60 * 1000L)
        assertEquals(0, opened)
        assertEquals(emptyList<Failure>(), errors())
        flow.resumed()
        assertEquals(1, opened)
    }

    @Test
    fun aConfirmationThatCannotBeOpenedIsAnError() {
        upToTheInstaller()
        flow.confirmationReady { throw IllegalStateException("no") }
        assertEquals(listOf(Failure.OTHER), errors())
        assertEquals(listOf<Failure?>(Failure.OTHER), released)
        assertFalse(flow.running)
    }

    @Test
    fun aConfirmationTheSystemSilentlyDropsIsAnError() {
        upToTheInstaller()
        confirmation()
        pass(UpdateFlow.SHOW_MS)
        assertEquals(listOf(Failure.OTHER), errors())
        assertFalse(flow.running)
    }

    /** The user presses "update": the screen closes and the install goes on. */
    private fun acceptedAndBack() {
        upToTheInstaller()
        confirmation()
        flow.paused()
        pass(2_000L)
        flow.resumed()
    }

    @Test
    fun comingBackWithoutAnAnswerNeitherReopensNorDiscardsTheInstall() {
        acceptedAndBack()
        repeat(3) {
            pass(30_000L)
            flow.paused()
            flow.resumed()
        }
        assertEquals(1, opened)
        assertEquals(emptyList<Failure>(), errors())
        assertEquals(emptyList<Failure?>(), released)
        assertTrue(flow.running)
    }

    private val confirmOffer = Triple(UpdateInstaller.PHASE_CONFIRM, 0.5, null as Failure?)

    @Test
    fun aConfirmationLeftUnansweredIsOfferedAgainAndTheOfferBringsItBack() {
        acceptedAndBack()
        // Long enough for an accepted install to have replaced the app.
        pass(UpdateFlow.CONFIRM_MS - 1)
        assertFalse(confirmOffer in events)
        pass(1)
        assertEquals(confirmOffer, events.last())
        assertEquals(emptyList<Failure>(), errors())
        // The session is left alone: it may still be installing.
        assertEquals(emptyList<Failure?>(), released)
        assertNull(flow.begin(v))
        assertEquals(2, opened)
    }

    @Test
    fun aReopeningThatDoesNotShowIsOfferedAgainNotDiscarded() {
        acceptedAndBack()
        pass(UpdateFlow.CONFIRM_MS)
        assertNull(flow.begin(v))
        events.clear()
        // An accepted session may not show its screen again: nothing is ended.
        pass(UpdateFlow.SHOW_MS)
        assertEquals(listOf(confirmOffer), events)
        assertEquals(emptyList<Failure?>(), released)
        assertTrue(flow.running)
        // Nor when it throws.
        val again = UpdateFlow({ _, _ -> }, { _, _, _ -> }, { clock })
        again.resumed()
        again.begin(v)
        again.committed { it, _ -> released += it }
        var calls = 0
        again.confirmationReady { if (++calls > 1) throw IllegalStateException("gone") }
        again.paused()
        clock += 2_000L
        again.resumed()
        again.begin(v)
        assertEquals(2, calls)
        assertEquals(emptyList<Failure?>(), released)
        assertTrue(again.running)
    }

    @Test
    fun theOfferIsNotMadeWhileTheAppIsAway() {
        acceptedAndBack()
        flow.paused()
        pass(60 * 60 * 1000L)
        assertFalse(confirmOffer in events)
        assertEquals(emptyList<Failure>(), errors())
    }

    @Test
    fun theAnswerThatArrivesAfterTheResumeWins() {
        upToTheInstaller()
        confirmation()
        flow.paused()
        flow.resumed()
        flow.end(Failure.CANCELLED)
        pass(UpdateFlow.CONFIRM_MS)
        assertFalse(confirmOffer in events)
        assertEquals(1, opened)
        assertEquals(listOf(Failure.CANCELLED), errors())
    }

    @Test
    fun anInstallerThatNeverAnswersIsAnError() {
        upToTheInstaller()
        pass(UpdateFlow.STATUS_MS)
        assertEquals(listOf(Failure.OTHER), errors())
        assertFalse(flow.running)
    }

    @Test
    fun theInstallerDeadlineOnlyCountsOnScreen() {
        upToTheInstaller()
        flow.paused()
        // Android 14 queues the broadcast of a cached app: the timer is due
        // long before the answer is delivered.
        pass(60 * 60 * 1000L)
        assertEquals(emptyList<Failure>(), errors())
        flow.resumed()
        pass(UpdateFlow.STATUS_MS - 1)
        confirmation()
        assertEquals(1, opened)
    }

    @Test
    fun committedInTheBackgroundTheDeadlineStartsOnTheWayBack() {
        flow.resumed()
        assertNotNull(flow.begin(v))
        flow.paused()
        flow.committed { it, _ -> released += it }
        pass(60 * 60 * 1000L)
        assertEquals(emptyList<Failure>(), errors())
        flow.resumed()
        pass(UpdateFlow.STATUS_MS)
        assertEquals(listOf(Failure.OTHER), errors())
    }

    @Test
    fun anErrorInTheWorkerEndsTheRunAndFreesIt() {
        val thrown = listOf(
            OutOfMemoryError() to Failure.OTHER,
            NoClassDefFoundError() to Failure.OTHER,
            IllegalStateException() to Failure.OTHER,
            IOException() to Failure.NETWORK,
        )
        for ((throwable, failure) in thrown) {
            events.clear()
            assertNotNull(flow.begin(v))
            flow.work({}) { throw throwable }
            assertEquals(listOf(failure), errors())
            assertFalse(flow.running)
        }
    }

    /** What the installer does before sending the user to the settings screen. */
    private fun askedForThePermission() {
        assertNotNull(flow.begin(v))
        flow.end(null)
        events.clear()
    }

    @Test
    fun backFromThePermissionScreenInTimeTheDownloadGoesOn() {
        askedForThePermission()
        var resumed = false
        flow.backFromPermission(UpdateFlow.PENDING_MS - 1, true) { resumed = true }
        assertTrue(resumed)
        assertEquals(emptyList<Failure>(), errors())
    }

    @Test
    fun backTooLateOrWithoutThePermissionThePageIsToldItWasCancelled() {
        for ((waited, allowed) in listOf(UpdateFlow.PENDING_MS to true, 1_000L to false)) {
            askedForThePermission()
            flow.backFromPermission(waited, allowed) { throw AssertionError("resumed") }
            assertEquals(listOf(Failure.CANCELLED), errors())
        }
    }

    @Test
    fun aSecondRequestJoinsTheDownloadHoweverLongItTakes() {
        flow.resumed()
        assertNotNull(flow.begin(v))
        flow.progress(UpdateInstaller.PHASE_DOWNLOAD, 0.4)
        pass(60 * 60 * 1000L)
        events.clear()
        assertNull(flow.begin(v))
        // The new card learns where it stands, and nothing is reported as failed.
        assertEquals(listOf(Triple(UpdateInstaller.PHASE_DOWNLOAD, 0.4, null as Failure?)), events)
    }

    @Test
    fun aSecondRequestBringsBackTheConfirmationThatIsWaiting() {
        upToTheInstaller()
        confirmation()
        flow.paused()
        flow.resumed()
        assertNull(flow.begin(v))
        assertEquals(2, opened)
    }

    @Test
    fun onceItEndsTheNextRequestStartsAFreshRun() {
        upToTheInstaller()
        flow.end(Failure.OTHER)
        assertNotNull(flow.begin(v))
        // Timers of the old run must not end the new one.
        pass(UpdateFlow.STATUS_MS)
        assertTrue(flow.running)
    }

    private val otherError = listOf(Failure.OTHER)

    @Test
    fun aReopeningThatKeepsFailingEndsInAnErrorWithoutDiscardingTheSession() {
        val discards = mutableListOf<Boolean>()
        flow.resumed()
        assertNotNull(flow.begin(v))
        flow.committed { _, discard -> discards += discard }
        var calls = 0
        flow.confirmationReady { if (++calls > 1) throw IllegalStateException("gone") }
        flow.paused()
        pass(2_000L)
        flow.resumed()
        pass(UpdateFlow.CONFIRM_MS)
        events.clear()
        assertNull(flow.begin(v))
        assertEquals(listOf(confirmOffer), events)
        assertNull(flow.begin(v))
        assertEquals(otherError, errors())
        // It may have been accepted: the run ends, the session stays.
        assertEquals(listOf(false), discards)
        assertNotNull(flow.begin(v))
    }

    @Test
    fun goingHomeBeforeADroppedWindowDoesNotCountAsShown() {
        upToTheInstaller()
        confirmation()
        pass(2_000L)
        flow.paused()
        flow.resumed()
        pass(UpdateFlow.CONFIRM_MS)
        assertNull(flow.begin(v))
        pass(UpdateFlow.SHOW_MS)
        assertEquals(otherError, errors())
        assertFalse(flow.running)
    }

    @Test
    fun aScreenThatLeavesAtOnceDoesNotCountAsShown() {
        acceptedAndBack()
        repeat(2) {
            pass(UpdateFlow.CONFIRM_MS)
            assertNull(flow.begin(v))
            flow.paused()
            flow.resumed()
        }
        pass(UpdateFlow.CONFIRM_MS)
        assertEquals(otherError, errors())
        assertFalse(flow.running)
    }

    @Test
    fun anotherVersionClosesThePendingRunAndStartsItsOwn() {
        acceptedAndBack()
        val old = flow.current
        events.clear()
        val next = flow.begin("0.15.0")
        assertNotNull(next)
        assertEquals(1, opened)
        assertEquals(listOf<Failure?>(Failure.CANCELLED), released)
        assertEquals(listOf(Triple(UpdateInstaller.PHASE_DOWNLOAD, 0.0, null as Failure?)), events)
        // Late news from the closed run changes nothing.
        events.clear()
        flow.progress(UpdateInstaller.PHASE_VERIFY, 1.0, old)
        flow.confirmationReady(old) { opened++ }
        assertFalse(flow.committed(old) { _, _ -> })
        flow.end(Failure.OTHER, old)
        assertEquals(emptyList<Any>(), events)
        assertEquals(1, opened)
        assertTrue(flow.isCurrent(next!!))
    }

    @Test
    fun theButtonDoesNotMakeTheCardJumpBack() {
        acceptedAndBack()
        pass(UpdateFlow.CONFIRM_MS)
        events.clear()
        assertNull(flow.begin(v))
        assertEquals(listOf(Triple(UpdateInstaller.PHASE_INSTALL, 0.5, null as Failure?)), events)
    }

    @Test
    fun anAcceptedInstallHas45SecondsBeforeTheOffer() {
        acceptedAndBack()
        pass(44_999L)
        assertFalse(confirmOffer in events)
        pass(1)
        assertEquals(confirmOffer, events.last())
    }
}
