package io.sentry.react.expo

import io.sentry.Hint
import io.sentry.ITransportFactory
import io.sentry.Sentry
import io.sentry.SentryEnvelope
import io.sentry.SentryEvent
import io.sentry.SentryLevel
import io.sentry.SentryOptions
import io.sentry.TransactionOptions
import io.sentry.UncaughtExceptionHandlerIntegration.UncaughtExceptionHint
import io.sentry.exception.ExceptionMechanismException
import io.sentry.hints.DiskFlushNotification
import io.sentry.transport.ITransport
import io.sentry.transport.RateLimiter
import io.sentry.util.HintUtils
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.junit.runners.JUnit4
import org.mockito.MockedStatic
import org.mockito.Mockito.doReturn
import org.mockito.Mockito.mockStatic
import org.mockito.Mockito.spy
import org.mockito.kotlin.any
import org.mockito.kotlin.never
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

@RunWith(JUnit4::class)
class SentryReactNativeHostHandlerTest {
    private var sentryMock: MockedStatic<Sentry>? = null
    private var transport: SlowDiskTransport? = null
    private val capturedEvents = CopyOnWriteArrayList<SentryEvent>()
    private val capturedHints = CopyOnWriteArrayList<Any?>()

    @After
    fun tearDown() {
        sentryMock?.close()
        transport?.let {
            Sentry.close()
            it.shutdown()
        }
    }

    /** Stores envelopes on a background thread after a delay, like a device with slow storage. */
    private class SlowDiskTransport : ITransport {
        val storedEventIds = CopyOnWriteArrayList<String>()
        private val executor = Executors.newSingleThreadExecutor()

        override fun send(
            envelope: SentryEnvelope,
            hint: Hint,
        ) {
            val eventId = envelope.header.eventId ?: return
            val notification = HintUtils.getSentrySdkHint(hint) as? DiskFlushNotification
            executor.execute {
                Thread.sleep(STORE_DELAY_MS)
                storedEventIds.add(eventId.toString())
                if (notification?.isFlushable(eventId) == true) {
                    notification.markFlushed()
                }
            }
        }

        override fun flush(timeoutMillis: Long) = Unit

        override fun getRateLimiter(): RateLimiter? = null

        override fun close(isRestarting: Boolean) = Unit

        override fun close() = Unit

        fun shutdown() {
            executor.shutdownNow()
        }
    }

    /** Starts a real SDK, so the tests cover the hint handling and not only the calls we make. */
    private fun initSentry(configure: (SentryOptions) -> Unit = {}): SlowDiskTransport {
        val slowTransport = SlowDiskTransport()
        transport = slowTransport
        Sentry.init { options ->
            options.dsn = "https://key@localhost/1"
            options.isEnableUncaughtExceptionHandler = false
            options.flushTimeoutMillis = FLUSH_TIMEOUT_MS
            options.setTransportFactory(ITransportFactory { _, _ -> slowTransport })
            options.beforeSend =
                SentryOptions.BeforeSendCallback { event, hint ->
                    capturedEvents.add(event)
                    capturedHints.add(HintUtils.getSentrySdkHint(hint))
                    event
                }
            configure(options)
        }
        return slowTransport
    }

    private fun elapsedMs(block: () -> Unit): Long {
        val start = System.nanoTime()
        block()
        return TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start)
    }

    /** Creates a handler that pretends `expo-updates` is on the classpath, so the rethrow is suppressed. */
    private fun handlerWithExpoUpdates(): SentryReactNativeHostHandler {
        val handler = spy(SentryReactNativeHostHandler())
        doReturn(true).`when`(handler).isExpoUpdatesPresent()
        return handler
    }

    /** Creates a handler that pretends `expo-updates` is absent, so the original exception is rethrown. */
    private fun handlerWithoutExpoUpdates(): SentryReactNativeHostHandler {
        val handler = spy(SentryReactNativeHostHandler())
        doReturn(false).`when`(handler).isExpoUpdatesPresent()
        return handler
    }

    @Test
    fun `does not capture when in developer support mode`() {
        initSentry()

        // In dev mode we bail early — no capture and no rethrow.
        handlerWithoutExpoUpdates().onReactInstanceException(true, RuntimeException("test"))

        assertTrue(capturedEvents.isEmpty())
    }

    @Test
    fun `does not capture when sentry is not enabled but still rethrows`() {
        sentryMock =
            mockStatic(Sentry::class.java).also {
                it.`when`<Boolean> { Sentry.isEnabled() }.thenReturn(false)
            }
        val originalException = RuntimeException("test")

        val thrown =
            assertThrows(RuntimeException::class.java) {
                handlerWithoutExpoUpdates().onReactInstanceException(false, originalException)
            }

        assertSame(originalException, thrown)
        sentryMock!!.verify({ Sentry.captureEvent(any(), any<Hint>()) }, never())
    }

    @Test
    fun `captures fatal exception with unhandled mechanism and rethrows`() {
        initSentry()
        val originalException = IllegalStateException("Fabric crash")

        val thrown =
            assertThrows(IllegalStateException::class.java) {
                handlerWithoutExpoUpdates().onReactInstanceException(false, originalException)
            }

        assertSame(originalException, thrown)
        assertEquals(1, capturedEvents.size)
        val event = capturedEvents.first()
        assertEquals(SentryLevel.FATAL, event.level)
        assertSame(originalException, event.throwable)
        val mechanismException = event.throwableMechanism as ExceptionMechanismException
        assertEquals("expoReactHost", mechanismException.exceptionMechanism.type)
        assertFalse("Mechanism should be unhandled", mechanismException.exceptionMechanism.isHandled!!)
        assertNotNull(mechanismException.thread)
    }

    @Test
    fun `waits until the event is stored before rethrowing`() {
        val transport = initSentry()

        assertThrows(IllegalStateException::class.java) {
            handlerWithoutExpoUpdates().onReactInstanceException(false, IllegalStateException("test"))
        }

        assertEquals(listOf(capturedEvents.single().eventId.toString()), transport.storedEventIds.toList())
    }

    @Test
    fun `captures without rethrowing when expo-updates is present`() {
        initSentry()

        // Must not throw — expo-updates' error-recovery flow gets a chance to run.
        handlerWithExpoUpdates().onReactInstanceException(false, IllegalStateException("test"))

        assertEquals(1, capturedEvents.size)
    }

    @Test
    fun `marks the run as crashed only when rethrowing`() {
        initSentry()

        handlerWithExpoUpdates().onReactInstanceException(false, IllegalStateException("recoverable"))
        assertThrows(IllegalStateException::class.java) {
            handlerWithoutExpoUpdates().onReactInstanceException(false, IllegalStateException("crash"))
        }

        assertEquals(listOf(false, true), capturedHints.map { it is UncaughtExceptionHint })
    }

    @Test
    fun `does not wait when the event is dropped`() {
        initSentry { it.beforeSend = SentryOptions.BeforeSendCallback { _, _ -> null } }

        val elapsed =
            elapsedMs {
                assertThrows(IllegalStateException::class.java) {
                    handlerWithoutExpoUpdates().onReactInstanceException(false, IllegalStateException("test"))
                }
            }

        assertTrue("Waited $elapsed ms for a dropped event", elapsed < FLUSH_TIMEOUT_MS)
    }

    @Test
    fun `waits for the event and not for an unsampled active transaction`() {
        val transport = initSentry { it.tracesSampleRate = 0.0 }
        Sentry.startTransaction("test", "test", TransactionOptions().apply { isBindToScope = true })

        val elapsed =
            elapsedMs {
                assertThrows(IllegalStateException::class.java) {
                    handlerWithoutExpoUpdates().onReactInstanceException(false, IllegalStateException("test"))
                }
            }

        assertTrue(transport.storedEventIds.contains(capturedEvents.single().eventId.toString()))
        assertTrue("Waited $elapsed ms for a dropped transaction", elapsed < FLUSH_TIMEOUT_MS)
    }

    @Test
    fun `rethrows original exception even when sentry capture fails`() {
        sentryMock =
            mockStatic(Sentry::class.java).also {
                it.`when`<Boolean> { Sentry.isEnabled() }.thenReturn(true)
                it.`when`<Any> { Sentry.getCurrentScopes() }.thenThrow(RuntimeException("Sentry internal error"))
            }
        val originalException = IllegalStateException("test")

        // Sentry's internal failure must be swallowed, but the original native exception is still
        // rethrown so Android's UncaughtExceptionHandler can terminate the process.
        val thrown =
            assertThrows(IllegalStateException::class.java) {
                handlerWithoutExpoUpdates().onReactInstanceException(false, originalException)
            }

        assertSame(originalException, thrown)
    }

    private companion object {
        const val STORE_DELAY_MS = 200L
        const val FLUSH_TIMEOUT_MS = 3000L
    }
}
