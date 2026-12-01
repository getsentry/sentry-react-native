package io.sentry.react

import io.sentry.NoOpLogger
import io.sentry.SentryEvent
import io.sentry.SentryLevel
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

@RunWith(RobolectricTestRunner::class)
class RNSentryJSHangTrackerTest {
    private val trace =
        """
        {
          "samples": [
            { "sf": 3, "tid": "7", "ts": "1000" },
            { "sf": 4, "tid": "7", "ts": "2000" }
          ],
          "stackFrames": {
            "1": { "name": "[root]", "category": "root" },
            "2": { "name": "main(app:///index.android.bundle:1:1)", "category": "JavaScript", "parent": 1, "funcVirtAddr": "100", "offset": "5" },
            "3": { "name": "work(app:///index.android.bundle:1:1)", "category": "JavaScript", "parent": 2, "line": "10", "column": "20" },
            "4": { "name": "[Native] jsonStringify", "category": "Native", "parent": 3 }
          }
        }
        """.trimIndent()

    private val jsResponsive = AtomicBoolean(true)
    private val paused = AtomicBoolean(false)
    private val samples = AtomicInteger(0)
    private val captured = CopyOnWriteArrayList<SentryEvent>()
    private var tracker: RNSentryJSHangTracker? = null

    @After
    fun tearDown() {
        tracker?.stop()
    }

    private fun createTracker(
        sampler: RNSentryJSHangTracker.Sampler =
            RNSentryJSHangTracker.Sampler {
                samples.incrementAndGet()
                RNSentryHermesSampler.Trace(trace, false)
            },
    ): RNSentryJSHangTracker =
        RNSentryJSHangTracker(
            { runnable ->
                if (jsResponsive.get()) {
                    runnable.run()
                }
                true
            },
            sampler,
            { event -> captured.add(event) },
            { paused.get() },
            NoOpLogger.getInstance(),
        ).also { tracker = it }

    private fun waitUntil(
        timeoutMs: Long = 3000,
        condition: () -> Boolean,
    ): Boolean {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (condition()) return true
            Thread.sleep(20)
        }
        return condition()
    }

    @Test
    fun `reports one hang when the JS thread stops answering`() {
        createTracker().start(300, "debug-id")
        Thread.sleep(250)

        jsResponsive.set(false)

        assertTrue(waitUntil { captured.size == 1 })
        Thread.sleep(600)
        assertEquals(1, captured.size)
        assertEquals(1, samples.get())
        val exception = captured[0].exceptions!!.single()
        assertEquals("JS Thread Hang", exception.type)
        assertEquals(listOf("main", "work"), exception.stacktrace!!.frames!!.map { it.function })
    }

    @Test
    fun `does not report before the JS thread answered once`() {
        jsResponsive.set(false)

        createTracker().start(300, null)

        Thread.sleep(800)
        assertEquals(0, captured.size)
        assertEquals(0, samples.get())
    }

    @Test
    fun `does not report while paused`() {
        createTracker().start(300, null)
        Thread.sleep(250)

        paused.set(true)
        jsResponsive.set(false)

        Thread.sleep(800)
        assertEquals(0, captured.size)
    }

    @Test
    fun `stop ends a running sample and waits for the tracker thread`() {
        val sampling = CountDownLatch(1)
        val sampleInterrupted = AtomicBoolean(false)
        val tracker =
            createTracker(
                RNSentryJSHangTracker.Sampler {
                    sampling.countDown()
                    try {
                        Thread.sleep(10_000)
                    } catch (e: InterruptedException) {
                        sampleInterrupted.set(true)
                        Thread.currentThread().interrupt()
                    }
                    RNSentryHermesSampler.Trace(trace, false)
                },
            )
        tracker.start(300, null)
        Thread.sleep(250)
        jsResponsive.set(false)
        assertTrue(sampling.await(3, TimeUnit.SECONDS))

        val start = System.nanoTime()
        tracker.stop()

        assertTrue(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start) < 1000)
        assertTrue(sampleInterrupted.get())
        assertFalse(tracker.isRunning)
        assertEquals(0, captured.size)
    }

    @Test
    fun `maps the JS frames of the newest stack of a profile and the oldest of an own sample`() {
        val growingTrace =
            """
            {
              "samples": [{ "sf": 2, "tid": "7", "ts": "1000" }, { "sf": 3, "tid": "7", "ts": "2000" }],
              "stackFrames": {
                "1": { "name": "[root]", "category": "root" },
                "2": { "name": "main(app:///index.android.bundle:1:1)", "category": "JavaScript", "parent": 1 },
                "3": { "name": "work(app:///index.android.bundle:1:1)", "category": "JavaScript", "parent": 2 }
              }
            }
            """.trimIndent()

        assertEquals(
            listOf("main", "work"),
            RNSentryJSHangTracker.framesFromHermesTrace(growingTrace, true).map { it.function },
        )
        assertEquals(
            listOf("main"),
            RNSentryJSHangTracker.framesFromHermesTrace(growingTrace, false).map { it.function },
        )
        val frames = RNSentryJSHangTracker.framesFromHermesTrace(trace, false)
        assertEquals(listOf("main", "work"), frames.map { it.function })
        assertEquals(106, frames[0].colno)
        assertEquals(20, frames[1].colno)
        assertTrue(frames.all { it.filename == "app:///index.android.bundle" && it.platform == "javascript" })
    }

    @Test
    fun `creates a handled JS hang event with the bundle Debug ID`() {
        val frames = RNSentryJSHangTracker.framesFromHermesTrace(trace, false)

        val event = RNSentryJSHangTracker.createEvent(2000, frames, "debug-id")

        assertEquals(SentryLevel.ERROR, event.level)
        val exception = event.exceptions!!.single()
        assertEquals("JS Thread Hang", exception.type)
        assertEquals("JS thread blocked for at least 2000 ms.", exception.value)
        assertEquals("JSHang", exception.mechanism!!.type)
        assertEquals(true, exception.mechanism!!.isHandled)
        val thread = event.threads!!.single()
        assertEquals("JavaScript", thread.name)
        assertEquals(false, thread.isMain)
        assertEquals(exception.stacktrace, thread.stacktrace)
        val image = event.debugMeta!!.images!!.single()
        assertEquals("sourcemap", image.type)
        assertEquals("debug-id", image.debugId)
        assertEquals("app:///index.android.bundle", image.codeFile)
    }
}
