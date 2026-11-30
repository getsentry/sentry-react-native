package io.sentry.react

import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.io.File
import java.io.IOException
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch

@RunWith(RobolectricTestRunner::class)
class RNSentryHermesSamplerTest {
    @get:Rule
    val folder = TemporaryFolder()

    private val calls = CopyOnWriteArrayList<String>()
    private val dumps = ArrayDeque<String>()

    private val fakeProfiler =
        object : RNSentryHermesSampler.Profiler {
            override fun enable() {
                calls.add("enable")
            }

            override fun disable() {
                calls.add("disable")
            }

            override fun dumpSampledTraceToFile(path: String) {
                calls.add("dump")
                File(path).writeText(dumps.removeFirstOrNull() ?: """{"samples":[]}""")
            }
        }

    @Before
    fun setUp() {
        RNSentryHermesSampler.setProfiler(fakeProfiler)
    }

    @After
    fun tearDown() {
        RNSentryHermesSampler.disableProfiling()
        RNSentryHermesSampler.setProfiler(null)
    }

    @Test
    fun `sample enables, disables, and dumps the sampler`() {
        val trace = RNSentryHermesSampler.sample(10, folder.root)

        assertEquals(listOf("enable", "disable", "dump"), calls)
        assertEquals("""{"samples":[]}""", trace!!.json.trim())
        assertFalse(trace.fromProfile)
        assertTrue(folder.root.listFiles()!!.isEmpty())
    }

    @Test
    fun `an interrupt ends the sample and the sampler is off`() {
        val started = CountDownLatch(1)
        val thread =
            Thread {
                started.countDown()
                RNSentryHermesSampler.sample(10_000, folder.root)
            }
        thread.start()
        started.await()
        while (!calls.contains("enable")) Thread.sleep(5)

        thread.interrupt()
        thread.join(1000)

        assertFalse(thread.isAlive)
        assertEquals("disable", calls[1])
    }

    @Test
    fun `sample retries disable when it throws once`() {
        var failedOnce = false
        RNSentryHermesSampler.setProfiler(
            object : RNSentryHermesSampler.Profiler {
                override fun enable() {
                    calls.add("enable")
                }

                override fun disable() {
                    calls.add("disable")
                    if (!failedOnce) {
                        failedOnce = true
                        throw IllegalStateException("disable failed")
                    }
                }

                override fun dumpSampledTraceToFile(path: String) {
                    calls.add("dump")
                }
            },
        )

        assertNull(RNSentryHermesSampler.sample(10, folder.root))
        assertEquals(listOf("enable", "disable", "disable"), calls)
    }

    @Test
    fun `sample dumps the running profile without turning the sampler off`() {
        RNSentryHermesSampler.startProfiling()
        calls.clear()

        val trace = RNSentryHermesSampler.sample(10_000, folder.root)

        assertEquals(listOf("dump"), calls)
        assertTrue(trace!!.fromProfile)
        assertTrue(folder.root.listFiles()!!.isEmpty())
    }

    @Test
    fun `stopProfiling merges the samples dumped for hangs into the profile`() {
        dumps.add(
            """{"samples":[{"sf":1,"ts":"1"}],"stackFrames":{"0":{"name":"[root]"},"1":{"name":"a","parent":0}}}""",
        )
        dumps.add(
            """{"samples":[{"sf":1,"ts":"2"}],"stackFrames":{"0":{"name":"[root]"},"1":{"name":"b","parent":0}}}""",
        )
        RNSentryHermesSampler.startProfiling()
        RNSentryHermesSampler.sample(10, folder.root)

        val merged = JSONObject(RNSentryHermesSampler.stopProfiling(folder.root).readText())

        val samples = merged.getJSONArray("samples")
        assertEquals(2, samples.length())
        assertEquals(1, samples.getJSONObject(0).getInt("sf"))
        assertEquals(3, samples.getJSONObject(1).getInt("sf"))
        val frames = merged.getJSONObject("stackFrames")
        assertEquals("a", frames.getJSONObject("1").getString("name"))
        assertEquals("b", frames.getJSONObject("3").getString("name"))
        assertEquals(2, frames.getJSONObject("3").getInt("parent"))
    }

    @Test
    fun `a new profile drops the hang dumps of an earlier profile`() {
        dumps.add("""{"samples":[{"sf":1}],"stackFrames":{"1":{"name":"old"}}}""")
        dumps.add("""{"samples":[],"stackFrames":{}}""")
        RNSentryHermesSampler.startProfiling()
        RNSentryHermesSampler.sample(10, folder.root)
        RNSentryHermesSampler.disableProfiling()

        RNSentryHermesSampler.startProfiling()
        val trace = RNSentryHermesSampler.stopProfiling(folder.root).readText()

        assertEquals("""{"samples":[],"stackFrames":{}}""", trace.trim())
    }

    @Test
    fun `stopProfiling keeps the last dump when a hang dump cannot be merged`() {
        dumps.add("not json")
        dumps.add("""{"samples":[{"sf":1}],"stackFrames":{"1":{"name":"b"}}}""")
        RNSentryHermesSampler.startProfiling()
        RNSentryHermesSampler.sample(10, folder.root)

        val trace = RNSentryHermesSampler.stopProfiling(folder.root).readText()

        assertEquals("""{"samples":[{"sf":1}],"stackFrames":{"1":{"name":"b"}}}""", trace.trim())
    }

    @Test
    fun `a profile cannot start in the middle of a sample`() {
        val sampling = Thread { RNSentryHermesSampler.sample(300, folder.root) }
        sampling.start()
        while (!calls.contains("enable")) Thread.sleep(5)

        RNSentryHermesSampler.startProfiling()

        assertEquals(listOf("enable", "disable", "dump", "disable", "enable"), calls)
        sampling.join(1000)
        assertFalse(sampling.isAlive)
    }

    @Test
    fun `stopProfiling disables the sampler even when the trace file cannot be created`() {
        RNSentryHermesSampler.startProfiling()
        calls.clear()

        try {
            RNSentryHermesSampler.stopProfiling(File(folder.root, "missing"))
            fail("Expected an IOException")
        } catch (e: IOException) {
            assertEquals(listOf("disable"), calls)
        }
    }

    @Test
    fun `stopProfiling returns the dumped trace`() {
        RNSentryHermesSampler.startProfiling()

        val trace = RNSentryHermesSampler.stopProfiling(folder.root)

        assertEquals(listOf("disable", "enable", "disable", "dump"), calls)
        assertTrue(trace.readText().contains("samples"))
    }
}
