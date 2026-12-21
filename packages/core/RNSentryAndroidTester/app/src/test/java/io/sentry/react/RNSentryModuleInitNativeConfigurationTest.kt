package io.sentry.react

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import com.facebook.react.bridge.JavaOnlyArray
import com.facebook.react.bridge.JavaOnlyMap
import com.facebook.react.bridge.Promise
import io.sentry.Hint
import io.sentry.ILogger
import io.sentry.Sentry.OptionsConfiguration
import io.sentry.SentryEvent
import io.sentry.SentryLevel
import io.sentry.android.core.SentryAndroid
import io.sentry.android.core.SentryAndroidOptions
import io.sentry.protocol.SentryException
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith
import org.mockito.Mockito.mockStatic
import org.mockito.kotlin.any
import org.mockito.kotlin.argumentCaptor
import org.mockito.kotlin.mock
import org.mockito.kotlin.times
import org.mockito.kotlin.verify
import org.mockito.kotlin.verifyNoInteractions
import org.mockito.kotlin.whenever
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class RNSentryModuleInitNativeConfigurationTest {
    companion object {
        private const val MISSING_OPTIONS_FILE = "non-existing-file"
        private const val DSN = "https://abc@def.ingest.sentry.io/1234567"
    }

    private val context: Context = ApplicationProvider.getApplicationContext()
    private val logger: ILogger = mock()

    @After
    fun tearDown() {
        // The configuration is kept for the whole process, replace it for the tests that follow.
        mockStatic(SentryAndroid::class.java).use {
            RNSentrySDK.init(context, {}, MISSING_OPTIONS_FILE, logger)
        }
    }

    @Test
    fun `initNativeSdk applies the configuration of the native init again`() {
        val configuration =
            OptionsConfiguration<SentryAndroidOptions> { options ->
                options.setBeforeSend { event, _ ->
                    event.setTag("native-before-send", "true")
                    event
                }
            }

        val options = startFromNativeThenFromJs(configuration, JavaOnlyMap.of("dsn", DSN))

        val event = options.beforeSend!!.execute(SentryEvent(), Hint())
        assertEquals("true", event!!.getTag("native-before-send"))
    }

    @Test
    fun `initNativeSdk applies the configuration of the native init after the JS options and the React defaults`() {
        var distSeenByConfiguration: String? = null
        var sdkNameSeenByConfiguration: String? = null
        val configuration =
            OptionsConfiguration<SentryAndroidOptions> { options ->
                distSeenByConfiguration = options.dist
                sdkNameSeenByConfiguration = options.sdkVersion?.name
                options.environment = "native-environment"
            }
        val rnOptions =
            JavaOnlyMap.of(
                "dsn",
                DSN,
                "dist",
                "js-dist",
                "environment",
                "js-environment",
            )

        val options = startFromNativeThenFromJs(configuration, rnOptions)

        assertEquals("js-dist", distSeenByConfiguration)
        assertEquals(RNSentryVersion.ANDROID_SDK_NAME, sdkNameSeenByConfiguration)
        assertEquals("js-dist", options.dist)
        assertEquals("native-environment", options.environment)
    }

    @Test
    fun `initNativeSdk keeps the logger that forwards to JS`() {
        val nativeLogger = mock<ILogger>()
        val configuration =
            OptionsConfiguration<SentryAndroidOptions> { options ->
                options.setLogger(nativeLogger)
            }

        val options = startFromNativeThenFromJs(configuration, JavaOnlyMap.of("dsn", DSN, "debug", true))

        options.logger.log(SentryLevel.ERROR, "test")
        verifyNoInteractions(nativeLogger)
    }

    @Test
    fun `initNativeSdk drops native events matching ignoreErrors even when the configuration sets a beforeSend`() {
        var nativeBeforeSendCalls = 0
        val configuration =
            OptionsConfiguration<SentryAndroidOptions> { options ->
                options.setBeforeSend { event, _ ->
                    nativeBeforeSendCalls++
                    event
                }
            }
        val rnOptions = JavaOnlyMap.of("dsn", DSN, "ignoreErrorsStr", JavaOnlyArray.of("DropThisError"))

        val options = startFromNativeThenFromJs(configuration, rnOptions)

        assertNull(options.beforeSend!!.execute(exceptionEvent("DropThisError: native"), Hint()))
        assertNotNull(options.beforeSend!!.execute(exceptionEvent("Keep this native exception"), Hint()))
        assertEquals(1, nativeBeforeSendCalls)
    }

    private fun exceptionEvent(value: String): SentryEvent =
        SentryEvent().apply {
            exceptions =
                listOf(
                    SentryException().apply {
                        type = "RuntimeException"
                        this.value = value
                    },
                )
        }

    /**
     * Starts with [RNSentrySDK] as the app does at launch, then with `initNativeSdk` as `Sentry.init`
     * in JS does, and returns the options of the second start.
     */
    private fun startFromNativeThenFromJs(
        configuration: OptionsConfiguration<SentryAndroidOptions>,
        rnOptions: JavaOnlyMap,
    ): SentryAndroidOptions {
        val reactContext = Utils.makeReactContextMock()
        whenever(reactContext.applicationContext).thenReturn(context)
        val module = RNSentryModuleImpl(reactContext)
        val promise = mock<Promise>()
        val options = SentryAndroidOptions()

        mockStatic(SentryAndroid::class.java).use { sentryAndroid ->
            RNSentrySDK.init(context, configuration, MISSING_OPTIONS_FILE, logger)
            module.initNativeSdk(rnOptions, promise)

            val startConfiguration = argumentCaptor<OptionsConfiguration<SentryAndroidOptions>>()
            sentryAndroid.verify(
                { SentryAndroid.init(any<Context>(), startConfiguration.capture()) },
                times(2),
            )
            startConfiguration.secondValue.configure(options)
        }

        verify(promise).resolve(true)
        return options
    }
}
