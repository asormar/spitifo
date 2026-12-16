package dev.spitifo

import dev.spitifo.UpdateChecks.Failure
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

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

    @Test
    fun comingBackWithoutAnAnswerOpensItOnceMoreAndThenGivesUp() {
        upToTheInstaller()
        confirmation()
        flow.paused()
        flow.resumed()
        pass(UpdateFlow.ANSWER_MS)
        assertEquals(2, opened)
        flow.paused()
        pass(UpdateFlow.SHOW_MS)
        flow.resumed()
        pass(UpdateFlow.ANSWER_MS)
        assertEquals(2, opened)
        assertEquals(listOf(Failure.CANCELLED), errors())
        assertFalse(flow.running)
    }

    @Test
    fun theAnswerThatArrivesAfterTheResumeWins() {
        upToTheInstaller()
        confirmation()
        flow.paused()
        flow.resumed()
        flow.end(Failure.CANCELLED)
        pass(UpdateFlow.ANSWER_MS)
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
