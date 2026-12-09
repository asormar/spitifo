package dev.spitifo

import dev.spitifo.ForcedRefreshLimiter.Verdict
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * A Drive 401 asks Kotlin for a forced silent refresh. It must never loop:
 * one in flight, a few per minute, and a token Drive refused is never pushed
 * again. JVM only: both classes have no Android code.
 */
class ForcedRefreshLimiterTest {

    private var clock = 0L
    private val limiter = ForcedRefreshLimiter(maxPerWindow = 3, windowMs = 60_000L, now = { clock })

    @Test
    fun onlyOneRefreshIsInFlight() {
        assertEquals(Verdict.START, limiter.request())
        assertEquals(Verdict.RUNNING, limiter.request())
        limiter.finish()
        assertEquals(Verdict.START, limiter.request())
    }

    @Test
    fun aFewPerMinuteThenTooMany() {
        repeat(3) {
            assertEquals(Verdict.START, limiter.request())
            limiter.finish()
            clock += 1_000
        }
        assertEquals(Verdict.TOO_MANY, limiter.request())
    }

    @Test
    fun theWindowSlides() {
        repeat(3) {
            limiter.request()
            limiter.finish()
        }
        assertEquals(Verdict.TOO_MANY, limiter.request())
        clock += 60_000
        assertEquals(Verdict.START, limiter.request())
    }

    @Test
    fun aTooManyRequestDoesNotStartAnything() {
        repeat(3) {
            limiter.request()
            limiter.finish()
        }
        assertEquals(Verdict.TOO_MANY, limiter.request())
        // Nothing was marked as running: after the window it starts normally.
        clock += 60_000
        assertEquals(Verdict.START, limiter.request())
        assertEquals(Verdict.RUNNING, limiter.request())
    }

    @Test
    fun aRejectedTokenIsRemembered() {
        val rejected = RejectedTokens(max = 2)
        assertFalse(rejected.contains("a"))
        rejected.add("a")
        rejected.add("a")
        assertTrue(rejected.contains("a"))
        assertFalse(rejected.contains("b"))
    }

    @Test
    fun onlyTheLatestRejectedTokensAreKept() {
        val rejected = RejectedTokens(max = 2)
        rejected.add("a")
        rejected.add("b")
        rejected.add("c")
        assertFalse(rejected.contains("a"))
        assertTrue(rejected.contains("b"))
        assertTrue(rejected.contains("c"))
    }
}
