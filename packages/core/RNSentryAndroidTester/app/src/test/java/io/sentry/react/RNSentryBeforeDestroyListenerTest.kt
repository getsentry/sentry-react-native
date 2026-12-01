package io.sentry.react

import android.app.Application
import android.content.Context
import android.content.ContextWrapper
import io.sentry.NoOpLogger
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.util.concurrent.CopyOnWriteArrayList

@RunWith(RobolectricTestRunner::class)
class RNSentryBeforeDestroyListenerTest {
    class FakeReactHost {
        val listeners = CopyOnWriteArrayList<() -> Unit>()

        fun addBeforeDestroyListener(onBeforeDestroy: () -> Unit) {
            listeners.add(onBeforeDestroy)
        }

        fun removeBeforeDestroyListener(onBeforeDestroy: () -> Unit) {
            listeners.remove(onBeforeDestroy)
        }

        fun destroy() {
            listeners.forEach { it.invoke() }
        }
    }

    class FakeApplication(
        private val host: FakeReactHost?,
    ) : Application() {
        fun getReactHost(): FakeReactHost? = host
    }

    open class FakeReactContext(
        private val application: Context,
    ) : ContextWrapper(application) {
        override fun getApplicationContext(): Context = application
    }

    class BridgelessContext(
        application: Context,
        private val bridgeless: Boolean,
    ) : FakeReactContext(application) {
        fun isBridgeless(): Boolean = bridgeless
    }

    private val host = FakeReactHost()
    private var calls = 0

    private fun register(context: Context): RNSentryBeforeDestroyListener? =
        RNSentryBeforeDestroyListener.register(context, { calls++ }, NoOpLogger.getInstance())

    @Test
    fun `runs the action when the bridgeless React host is destroyed`() {
        val listener = register(BridgelessContext(FakeApplication(host), true))

        assertNotNull(listener)
        assertEquals(1, host.listeners.size)
        host.destroy()
        assertEquals(1, calls)
    }

    @Test
    fun `unregister removes the listener from the React host`() {
        val listener = register(BridgelessContext(FakeApplication(host), true))

        listener!!.unregister()

        assertTrue(host.listeners.isEmpty())
        host.destroy()
        assertEquals(0, calls)
    }

    @Test
    fun `unregister works from inside the listener`() {
        var listener: RNSentryBeforeDestroyListener? = null
        listener =
            RNSentryBeforeDestroyListener.register(
                BridgelessContext(FakeApplication(host), true),
                {
                    calls++
                    listener!!.unregister()
                },
                NoOpLogger.getInstance(),
            )

        host.destroy()

        assertEquals(1, calls)
        assertTrue(host.listeners.isEmpty())
    }

    @Test
    fun `does not register on the bridge`() {
        assertNull(register(BridgelessContext(FakeApplication(host), false)))
        assertTrue(host.listeners.isEmpty())
    }

    @Test
    fun `does not register before React Native has bridgeless mode`() {
        assertNull(register(FakeReactContext(FakeApplication(host))))
        assertTrue(host.listeners.isEmpty())
    }

    @Test
    fun `does not register without a React host`() {
        assertNull(register(BridgelessContext(FakeApplication(null), true)))
    }

    @Test
    fun `does not register when the application has no React host getter`() {
        assertNull(register(BridgelessContext(Application(), true)))
    }

    @Test
    fun `a throwing action does not reach React Native`() {
        RNSentryBeforeDestroyListener.register(
            BridgelessContext(FakeApplication(host), true),
            { throw IllegalStateException("cleanup failed") },
            NoOpLogger.getInstance(),
        )

        host.destroy()
    }
}
