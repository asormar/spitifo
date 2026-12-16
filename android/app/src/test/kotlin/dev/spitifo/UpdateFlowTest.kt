package dev.spitifo

import dev.spitifo.UpdateChecks.Failure
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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
    )

    private fun pass(ms: Long) {
        clock += ms
        val due = timers.filter { it.first <= clock }
        timers.removeAll(due)
        due.forEach { it.second() }
    }

    private fun upToTheInstaller() {
        flow.resumed()
        assertTrue(flow.begin())
        flow.committed { released += it }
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
        assertFalse(flow.begin())
        assertEquals(2, opened)
    }

    @Test
    fun aReopeningThatDoesNotShowIsOfferedAgainNotDiscarded() {
        acceptedAndBack()
        pass(UpdateFlow.CONFIRM_MS)
        assertFalse(flow.begin())
        events.clear()
        // An accepted session may not show its screen again: nothing is ended.
        pass(UpdateFlow.SHOW_MS)
        assertEquals(listOf(confirmOffer), events)
        assertEquals(emptyList<Failure?>(), released)
        assertTrue(flow.running)
        // Nor when it throws.
        val again = UpdateFlow({ _, _ -> }, { _, _, _ -> })
        again.resumed()
        again.begin()
        again.committed { released += it }
        var calls = 0
        again.confirmationReady { if (++calls > 1) throw IllegalStateException("gone") }
        again.paused()
        again.resumed()
        again.begin()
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
        assertTrue(flow.begin())
        flow.paused()
        flow.committed { released += it }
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
            assertTrue(flow.begin())
            flow.work({}) { throw throwable }
            assertEquals(listOf(failure), errors())
            assertFalse(flow.running)
        }
    }

    /** What the installer does before sending the user to the settings screen. */
    private fun askedForThePermission() {
        assertTrue(flow.begin())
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
        assertTrue(flow.begin())
        flow.progress(UpdateInstaller.PHASE_DOWNLOAD, 0.4)
        pass(60 * 60 * 1000L)
        events.clear()
        assertFalse(flow.begin())
        // The new card learns where it stands, and nothing is reported as failed.
        assertEquals(listOf(Triple(UpdateInstaller.PHASE_DOWNLOAD, 0.4, null as Failure?)), events)
    }

    @Test
    fun aSecondRequestBringsBackTheConfirmationThatIsWaiting() {
        upToTheInstaller()
        confirmation()
        flow.paused()
        flow.resumed()
        assertFalse(flow.begin())
        assertEquals(2, opened)
    }

    @Test
    fun onceItEndsTheNextRequestStartsAFreshRun() {
        upToTheInstaller()
        flow.end(Failure.OTHER)
        assertTrue(flow.begin())
        // Timers of the old run must not end the new one.
        pass(UpdateFlow.STATUS_MS)
        assertTrue(flow.running)
    }
}
