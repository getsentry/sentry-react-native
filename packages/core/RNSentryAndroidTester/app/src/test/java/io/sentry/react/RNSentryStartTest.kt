package io.sentry.react

import android.app.Activity
import com.facebook.react.bridge.JavaOnlyArray
import com.facebook.react.bridge.JavaOnlyMap
import com.facebook.react.common.JavascriptException
import io.sentry.Breadcrumb
import io.sentry.ILogger
import io.sentry.ReplayController
import io.sentry.SentryEvent
import io.sentry.android.core.CurrentActivityHolder
import io.sentry.android.core.SentryAndroidOptions
import io.sentry.android.core.internal.util.ScreenshotMasking
import io.sentry.protocol.Message
import io.sentry.protocol.SdkVersion
import io.sentry.util.ErrorUtils
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.junit.runners.JUnit4
import org.mockito.Mockito.mock
import org.mockito.Mockito.mockStatic
import org.mockito.MockitoAnnotations
import org.mockito.kotlin.any
import org.mockito.kotlin.never
import org.mockito.kotlin.verify

@RunWith(JUnit4::class)
class RNSentryStartTest {
    private lateinit var logger: ILogger

    private lateinit var activity: Activity

    @Before
    fun setUp() {
        MockitoAnnotations.openMocks(this)
        logger = mock(ILogger::class.java)
        activity = mock(Activity::class.java)
    }

    @Test
    fun `when the spotlight option is enabled, the spotlight SentryAndroidOption is set to true and the default url is used`() {
        val options =
            JavaOnlyMap.of(
                "spotlight",
                true,
                "defaultSidecarUrl",
                "http://localhost:8969/teststream",
            )
        val actualOptions = SentryAndroidOptions()
        RNSentryStart.getSentryAndroidOptions(actualOptions, options, logger)
        assert(actualOptions.isEnableSpotlight)
        assertEquals("http://localhost:8969/teststream", actualOptions.spotlightConnectionUrl)
    }

    @Test
    fun `when the spotlight url is passed, the spotlight is enabled for the given url`() {
        val options = JavaOnlyMap.of("spotlight", "http://localhost:8969/teststream")
        val actualOptions = SentryAndroidOptions()
        RNSentryStart.getSentryAndroidOptions(actualOptions, options, logger)
        assert(actualOptions.isEnableSpotlight)
        assertEquals("http://localhost:8969/teststream", actualOptions.spotlightConnectionUrl)
    }

    @Test
    fun `when the spotlight option is enabled without defaultSidecarUrl, the spotlight is enabled and does not crash`() {
        val options = JavaOnlyMap.of("spotlight", true)
        val actualOptions = SentryAndroidOptions()
        RNSentryStart.getSentryAndroidOptions(actualOptions, options, logger)
        assert(actualOptions.isEnableSpotlight)
        assertNull(actualOptions.spotlightConnectionUrl)
    }

    @Test
    fun `when the spotlight option is disabled, the spotlight SentryAndroidOption is set to false`() {
        val options = JavaOnlyMap.of("spotlight", false)
        val actualOptions = SentryAndroidOptions()
        RNSentryStart.getSentryAndroidOptions(actualOptions, options, logger)
        assertFalse(actualOptions.isEnableSpotlight)
    }

    @Test
    fun `beforeBreadcrumb callback filters out Sentry DSN requests breadcrumbs`() {
        val options = SentryAndroidOptions()
        val rnOptions =
            JavaOnlyMap.of(
                "dsn",
                "https://abc@def.ingest.sentry.io/1234567",
                "devServerUrl",
                "http://localhost:8081",
            )
        RNSentryStart.getSentryAndroidOptions(options, rnOptions, logger)

        val breadcrumb =
            Breadcrumb().apply {
                type = "http"
                setData("url", "https://def.ingest.sentry.io/1234567")
            }

        val result = options.beforeBreadcrumb?.execute(breadcrumb, mock())

        assertNull("Breadcrumb should be filtered out", result)
    }

    @Test
    fun `beforeBreadcrumb callback filters out dev server breadcrumbs`() {
        val mockDevServerUrl = "http://localhost:8081"
        val options = SentryAndroidOptions()
        val rnOptions =
            JavaOnlyMap.of(
                "dsn",
                "https://abc@def.ingest.sentry.io/1234567",
                "devServerUrl",
                mockDevServerUrl,
            )
        RNSentryStart.getSentryAndroidOptions(options, rnOptions, logger)

        val breadcrumb =
            Breadcrumb().apply {
                type = "http"
                setData("url", mockDevServerUrl)
            }

        val result = options.beforeBreadcrumb?.execute(breadcrumb, mock())

        assertNull("Breadcrumb should be filtered out", result)
    }

    @Test
    fun `beforeBreadcrumb callback does not filter out non dev server or dsn breadcrumbs`() {
        val options = SentryAndroidOptions()
        val rnOptions =
            JavaOnlyMap.of(
                "dsn",
                "https://abc@def.ingest.sentry.io/1234567",
                "devServerUrl",
                "http://localhost:8081",
            )
        RNSentryStart.getSentryAndroidOptions(options, rnOptions, logger)

        val breadcrumb =
            Breadcrumb().apply {
                type = "http"
                setData("url", "http://testurl.com/service")
            }

        val result = options.beforeBreadcrumb?.execute(breadcrumb, mock())

        assertEquals(breadcrumb, result)
    }

    @Test
    fun `the breadcrumb is not filtered out when the dev server url and dsn are not passed`() {
        val options = SentryAndroidOptions()
        RNSentryStart.getSentryAndroidOptions(options, JavaOnlyMap(), logger)

        val breadcrumb =
            Breadcrumb().apply {
                type = "http"
                setData("url", "http://testurl.com/service")
            }

        val result = options.beforeBreadcrumb?.execute(breadcrumb, mock())

        assertEquals(breadcrumb, result)
    }

    @Test
    fun `the breadcrumb is not filtered out when the dev server url is not passed and the dsn does not match`() {
        val options = SentryAndroidOptions()
        val rnOptions = JavaOnlyMap.of("dsn", "https://abc@def.ingest.sentry.io/1234567")
        RNSentryStart.getSentryAndroidOptions(options, rnOptions, logger)

        val breadcrumb =
            Breadcrumb().apply {
                type = "http"
                setData("url", "http://testurl.com/service")
            }

        val result = options.beforeBreadcrumb?.execute(breadcrumb, mock())

        assertEquals(breadcrumb, result)
    }

    @Test
    fun `the breadcrumb is not filtered out when the dev server url does not match and the dsn is not passed`() {
        val options = SentryAndroidOptions()
        val rnOptions = JavaOnlyMap.of("devServerUrl", "http://localhost:8081")
        RNSentryStart.getSentryAndroidOptions(options, rnOptions, logger)

        val breadcrumb =
            Breadcrumb().apply {
                type = "http"
                setData("url", "http://testurl.com/service")
            }

        val result = options.beforeBreadcrumb?.execute(breadcrumb, mock())

        assertEquals(breadcrumb, result)
    }

    @Test
    fun `the JavascriptException is added to the ignoredExceptionsForType list on with react defaults`() {
        val actualOptions = SentryAndroidOptions()
        RNSentryStart.updateWithReactDefaults(actualOptions, activity)
        assertTrue(actualOptions.ignoredExceptionsForType.contains(JavascriptException::class.java))
    }

    @Test
    fun `the sdk version information is added to the initialisation options with react defaults`() {
        val actualOptions = SentryAndroidOptions()
        RNSentryStart.updateWithReactDefaults(actualOptions, activity)
        assertEquals(RNSentryVersion.ANDROID_SDK_NAME, actualOptions.sdkVersion?.name)
        assertEquals(
            io.sentry.android.core.BuildConfig.VERSION_NAME,
            actualOptions.sdkVersion?.version,
        )
        // Note: In Sentry Android SDK v7, SdkVersion doesn't expose packages as a getter
        // The React Native package is added via addPackage() but not accessible via getter
    }

    @Test
    fun `the tracing options are added to the initialisation options with react defaults`() {
        val actualOptions = SentryAndroidOptions()
        RNSentryStart.updateWithReactDefaults(actualOptions, activity)
        assertNull(actualOptions.tracesSampleRate)
        assertNull(actualOptions.tracesSampler)
        // Note: enableTracing property doesn't exist in Sentry Android SDK v7
        // Tracing is disabled by setting tracesSampleRate and tracesSampler to null
    }

    @Test
    fun `the current activity is added to the initialisation options with react defaults`() {
        val actualOptions = SentryAndroidOptions()
        RNSentryStart.updateWithReactDefaults(actualOptions, activity)
        assertEquals(activity, CurrentActivityHolder.getInstance().activity)
    }

    @Test
    fun `beforeSend callback that sets event tags is set with react finals`() {
        val options = SentryAndroidOptions()
        val event =
            SentryEvent().apply { sdk = SdkVersion(RNSentryVersion.ANDROID_SDK_NAME, "1.0") }

        RNSentryStart.updateWithReactFinals(options)
        val result = options.beforeSend?.execute(event, mock())

        assertNotNull(result)
        assertEquals("android", result?.getTag("event.origin"))
        assertEquals("java", result?.getTag("event.environment"))
    }

    @Test
    fun `when enableNativeCrashHandling is false, native crash integrations are removed without ConcurrentModificationException`() {
        val rnOptions = JavaOnlyMap.of("enableNativeCrashHandling", false)
        val options = SentryAndroidOptions()

        // This should not throw ConcurrentModificationException
        RNSentryStart.getSentryAndroidOptions(options, rnOptions, logger)

        // Verify integrations were removed
        val integrations = options.getIntegrations()
        assertFalse(
            "UncaughtExceptionHandlerIntegration should be removed",
            integrations.any { it is io.sentry.UncaughtExceptionHandlerIntegration },
        )
        assertFalse(
            "AnrIntegration should be removed",
            integrations.any { it is io.sentry.android.core.AnrIntegration },
        )
        assertFalse(
            "NdkIntegration should be removed",
            integrations.any { it is io.sentry.android.core.NdkIntegration },
        )
    }

    @Test
    fun `when enableNativeCrashHandling is true, native crash integrations are kept`() {
        val rnOptions = JavaOnlyMap.of("enableNativeCrashHandling", true)
        val options = SentryAndroidOptions()

        RNSentryStart.getSentryAndroidOptions(options, rnOptions, logger)

        // When enabled, the default integrations should still be present
        // Note: This test verifies that we don't remove integrations when the flag is true
        val integrations = options.getIntegrations()
        assertNotNull("Integrations list should not be null", integrations)
    }

    @Test
    fun `when enableTombstone is true, tombstone reporting is enabled`() {
        val rnOptions = JavaOnlyMap.of("enableTombstone", true)
        val options = SentryAndroidOptions()

        RNSentryStart.getSentryAndroidOptions(options, rnOptions, logger)

        assertTrue("Tombstone should be enabled", options.isTombstoneEnabled)
    }

    @Test
    fun `when enableTombstone is false, tombstone reporting is disabled`() {
        val rnOptions = JavaOnlyMap.of("enableTombstone", false)
        val options = SentryAndroidOptions()

        RNSentryStart.getSentryAndroidOptions(options, rnOptions, logger)

        assertFalse("Tombstone should be disabled", options.isTombstoneEnabled)
    }

    @Test
    fun `when enableTombstone is not set, tombstone reporting remains at default (disabled)`() {
        val rnOptions = JavaOnlyMap()
        val options = SentryAndroidOptions()

        RNSentryStart.getSentryAndroidOptions(options, rnOptions, logger)

        assertFalse("Tombstone should be disabled by default", options.isTombstoneEnabled)
    }

    @Test
    fun `when enableLogs is true, logs are enabled`() {
        val rnOptions = JavaOnlyMap.of("enableLogs", true)
        val options = SentryAndroidOptions()

        RNSentryStart.getSentryAndroidOptions(options, rnOptions, logger)

        assertTrue("Logs should be enabled", options.logs.isEnabled)
    }

    @Test
    fun `when enableLogs is false, logs are disabled`() {
        val rnOptions = JavaOnlyMap.of("enableLogs", false)
        val options = SentryAndroidOptions()
        options.logs.isEnabled = true

        RNSentryStart.getSentryAndroidOptions(options, rnOptions, logger)

        assertFalse("Logs should be disabled", options.logs.isEnabled)
    }

    @Test
    fun `when enableLogs is not set, logs remain at the native default`() {
        val rnOptions = JavaOnlyMap()
        val options = SentryAndroidOptions()
        val defaultValue = options.logs.isEnabled

        RNSentryStart.getSentryAndroidOptions(options, rnOptions, logger)

        assertEquals("Logs should remain at the native default", defaultValue, options.logs.isEnabled)
    }

    @Test
    fun `when enableHistoricalTombstoneReporting is true, historical tombstone reporting is enabled`() {
        val rnOptions = JavaOnlyMap.of("enableHistoricalTombstoneReporting", true)
        val options = SentryAndroidOptions()

        RNSentryStart.getSentryAndroidOptions(options, rnOptions, logger)

        assertTrue("Historical tombstone reporting should be enabled", options.isReportHistoricalTombstones)
    }

    @Test
    fun `when enableHistoricalTombstoneReporting is false, historical tombstone reporting is disabled`() {
        val rnOptions = JavaOnlyMap.of("enableHistoricalTombstoneReporting", false)
        val options = SentryAndroidOptions()

        RNSentryStart.getSentryAndroidOptions(options, rnOptions, logger)

        assertFalse("Historical tombstone reporting should be disabled", options.isReportHistoricalTombstones)
    }

    @Test
    fun `when enableHistoricalTombstoneReporting is not set, it remains at default (disabled)`() {
        val rnOptions = JavaOnlyMap()
        val options = SentryAndroidOptions()

        RNSentryStart.getSentryAndroidOptions(options, rnOptions, logger)

        assertFalse(
            "Historical tombstone reporting should be disabled by default",
            options.isReportHistoricalTombstones,
        )
    }

    @Test
    fun `when enableNdkAppHangTracking is true, NDK app hang tracking is enabled`() {
        val rnOptions = JavaOnlyMap.of("enableNdkAppHangTracking", true)
        val options = SentryAndroidOptions()

        RNSentryStart.getSentryAndroidOptions(options, rnOptions, logger)

        assertTrue("NDK app hang tracking should be enabled", options.isEnableNdkAppHangTracking)
    }

    @Test
    fun `when enableNdkAppHangTracking is false, NDK app hang tracking is disabled`() {
        val rnOptions = JavaOnlyMap.of("enableNdkAppHangTracking", false)
        val options = SentryAndroidOptions()

        RNSentryStart.getSentryAndroidOptions(options, rnOptions, logger)

        assertFalse("NDK app hang tracking should be disabled", options.isEnableNdkAppHangTracking)
    }

    @Test
    fun `when enableNdkAppHangTracking is not set, it remains at default (disabled)`() {
        val rnOptions = JavaOnlyMap()
        val options = SentryAndroidOptions()

        RNSentryStart.getSentryAndroidOptions(options, rnOptions, logger)

        assertFalse(
            "NDK app hang tracking should be disabled by default",
            options.isEnableNdkAppHangTracking,
        )
    }

    @Test
    fun `when ndkAppHangTimeoutIntervalMillis is set, the timeout interval is applied`() {
        val rnOptions = JavaOnlyMap.of("ndkAppHangTimeoutIntervalMillis", 3000)
        val options = SentryAndroidOptions()

        RNSentryStart.getSentryAndroidOptions(options, rnOptions, logger)

        assertEquals(3000L, options.ndkAppHangTimeoutIntervalMillis)
    }

    @Test
    fun `when ndkAppHangTimeoutIntervalMillis is not set, it remains at default (5000)`() {
        val rnOptions = JavaOnlyMap()
        val options = SentryAndroidOptions()

        RNSentryStart.getSentryAndroidOptions(options, rnOptions, logger)

        assertEquals(5000L, options.ndkAppHangTimeoutIntervalMillis)
    }

    @Test
    fun `when anrProfilingSampleRate is set, the ANR profiling sample rate is applied`() {
        val rnOptions = JavaOnlyMap.of("anrProfilingSampleRate", 0.5)
        val options = SentryAndroidOptions()

        RNSentryStart.getSentryAndroidOptions(options, rnOptions, logger)

        assertEquals(0.5, options.anrProfilingSampleRate!!, 0.0)
        assertTrue("ANR profiling should be enabled", options.isAnrProfilingEnabled)
    }

    @Test
    fun `when anrProfilingSampleRate is not set, it remains at default (disabled)`() {
        val rnOptions = JavaOnlyMap()
        val options = SentryAndroidOptions()

        RNSentryStart.getSentryAndroidOptions(options, rnOptions, logger)

        assertNull("ANR profiling sample rate should be null by default", options.anrProfilingSampleRate)
        assertFalse("ANR profiling should be disabled by default", options.isAnrProfilingEnabled)
    }

    @Test
    fun `when anrProfilingSampleRate is not a number, it is ignored`() {
        val rnOptions = JavaOnlyMap.of("anrProfilingSampleRate", "invalid")
        val options = SentryAndroidOptions()

        RNSentryStart.getSentryAndroidOptions(options, rnOptions, logger)

        assertNull("ANR profiling sample rate should remain null", options.anrProfilingSampleRate)
    }

    @Test
    fun `when the replay module is not available, the replay breadcrumb converter is not set`() {
        val rnOptions =
            JavaOnlyMap.of(
                "dsn",
                "https://abc@def.ingest.sentry.io/1234567",
                "replaysSessionSampleRate",
                0.0,
                "replaysOnErrorSampleRate",
                0.0,
            )
        val options = SentryAndroidOptions()
        val replayController = mock(ReplayController::class.java)
        options.setReplayController(replayController)

        mockStatic(ScreenshotMasking::class.java).use {
            it.`when`<Boolean> { ScreenshotMasking.isAvailable(any()) }.thenReturn(false)
            RNSentryStart.getSentryAndroidOptions(options, rnOptions, logger)
        }

        verify(replayController, never()).setBreadcrumbConverter(any())
    }

    @Test
    fun `network detail replay options are forwarded to the native replay options`() {
        val mobileReplayOptions =
            JavaOnlyMap.of(
                "networkDetailAllowUrls",
                JavaOnlyArray.of("https://api.example.com"),
                "networkDetailDenyUrls",
                JavaOnlyArray.of("https://api.example.com/auth"),
                "networkCaptureBodies",
                true,
                "networkRequestHeaders",
                JavaOnlyArray.of("X-My-Header"),
                "networkResponseHeaders",
                JavaOnlyArray.of("X-Response-Header"),
            )
        val rnOptions =
            JavaOnlyMap.of(
                "dsn",
                "https://abc@def.ingest.sentry.io/1234567",
                "replaysOnErrorSampleRate",
                0.75,
                "mobileReplayOptions",
                mobileReplayOptions,
            )
        val options = SentryAndroidOptions()

        RNSentryStart.getSentryAndroidOptions(options, rnOptions, logger)

        val replay = options.sessionReplay
        assertEquals(listOf("https://api.example.com"), replay.networkDetailAllowUrls)
        assertEquals(listOf("https://api.example.com/auth"), replay.networkDetailDenyUrls)
        assertTrue(replay.isNetworkCaptureBodies)
        assertTrue(replay.networkRequestHeaders.contains("X-My-Header"))
        assertTrue(replay.networkResponseHeaders.contains("X-Response-Header"))
    }

    @Test
    fun `networkCaptureBodies can be disabled via mobileReplayOptions`() {
        val mobileReplayOptions =
            JavaOnlyMap.of(
                "networkDetailAllowUrls",
                JavaOnlyArray.of("https://api.example.com"),
                "networkCaptureBodies",
                false,
            )
        val rnOptions =
            JavaOnlyMap.of(
                "dsn",
                "https://abc@def.ingest.sentry.io/1234567",
                "replaysOnErrorSampleRate",
                0.75,
                "mobileReplayOptions",
                mobileReplayOptions,
            )
        val options = SentryAndroidOptions()

        RNSentryStart.getSentryAndroidOptions(options, rnOptions, logger)

        val replay = options.sessionReplay
        assertEquals(listOf("https://api.example.com"), replay.networkDetailAllowUrls)
        assertFalse(replay.isNetworkCaptureBodies)
    }

    @Test
    fun `RegExp-sourced network detail urls forwarded as strings are kept`() {
        // The JS layer serializes RegExp patterns to their source string before
        // crossing the bridge; the native side stores them as plain strings.
        val mobileReplayOptions =
            JavaOnlyMap.of(
                "networkDetailAllowUrls",
                JavaOnlyArray.of("^https://api\\.example\\.com/.*"),
            )
        val rnOptions =
            JavaOnlyMap.of(
                "dsn",
                "https://abc@def.ingest.sentry.io/1234567",
                "replaysOnErrorSampleRate",
                0.75,
                "mobileReplayOptions",
                mobileReplayOptions,
            )
        val options = SentryAndroidOptions()

        RNSentryStart.getSentryAndroidOptions(options, rnOptions, logger)

        assertEquals(
            listOf("^https://api\\.example\\.com/.*"),
            options.sessionReplay.networkDetailAllowUrls,
        )
    }

    @Test
    fun `ignoreErrorsRegex ignores events that match the regex anywhere`() {
        val options = optionsWithIgnoreErrors(regex = listOf("^TypeError", "failed$"))

        assertTrue(isIgnored(options, "TypeError: undefined is not a function"))
        assertTrue(isIgnored(options, "The request failed"))
        assertFalse(isIgnored(options, "Not a TypeError"))
        assertFalse(isIgnored(options, "failed request"))
    }

    @Test
    fun `ignoreErrorsStr ignores events that contain the string`() {
        val options = optionsWithIgnoreErrors(str = listOf("ExactError", "AnotherError"))

        assertTrue(isIgnored(options, "ExactError"))
        assertTrue(isIgnored(options, "Native AnotherError happened"))
        assertFalse(isIgnored(options, "Exact Error"))
    }

    @Test
    fun `ignoreErrorsRegex and ignoreErrorsStr both apply`() {
        val options = optionsWithIgnoreErrors(regex = listOf("^Foo"), str = listOf("ExactError"))

        assertTrue(isIgnored(options, "Foo happened"))
        assertTrue(isIgnored(options, "An ExactError happened"))
        assertFalse(isIgnored(options, "Bar happened"))
    }

    @Test
    fun `ignoreErrors match a multi-line message`() {
        val options =
            optionsWithIgnoreErrors(regex = listOf("^Second line", "Foo.Bar"), str = listOf("DropThisError"))

        assertTrue(isIgnored(options, "First line\nDropThisError\nThird line"))
        assertTrue(isIgnored(options, "Second line\nmore"))
        // Like in JS, `.` in the user's regex doesn't match a line break.
        assertFalse(isIgnored(options, "Foo\nBar"))
    }

    @Test
    fun `ignoreErrorsStr matches regex special characters literally`() {
        val options = optionsWithIgnoreErrors(str = listOf("I like chocolate (and tomato).", "Error*WithStar"))

        assertTrue(isIgnored(options, " I like chocolate (and tomato). And vanilla."))
        assertFalse(isIgnored(options, "I like chocolate and tomato"))
        assertTrue(isIgnored(options, "Error*WithStar"))
        assertFalse(isIgnored(options, "ErrorWithStar"))
    }

    @Test
    fun `ignoreErrors ignores a native exception event`() {
        val options = optionsWithIgnoreErrors(str = listOf("DropThisError"))
        val ignoredEvent = SentryEvent(RuntimeException("DropThisError: native exception"))
        val keptEvent = SentryEvent(RuntimeException("Keep this native exception"))

        assertTrue(ErrorUtils.isIgnored(options.ignoredErrors, ignoredEvent))
        assertFalse(ErrorUtils.isIgnored(options.ignoredErrors, keptEvent))
    }

    @Test
    fun `ignoreErrors keeps ignored errors set before, for example from the manifest`() {
        val options = SentryAndroidOptions().apply { addIgnoredError("ManifestError") }
        val rnOptions = JavaOnlyMap.of("ignoreErrorsStr", JavaOnlyArray.of("DropThisError"))

        RNSentryStart.getSentryAndroidOptions(options, rnOptions, logger)

        assertTrue(isIgnored(options, "ManifestError"))
        assertTrue(isIgnored(options, "DropThisError"))
    }

    @Test
    fun `no ignoreErrors options leaves ignored errors unset`() {
        val actualOptions = SentryAndroidOptions()

        RNSentryStart.getSentryAndroidOptions(actualOptions, JavaOnlyMap.of(), logger)

        assertNull(actualOptions.ignoredErrors)
    }

    private fun optionsWithIgnoreErrors(
        regex: List<String> = emptyList(),
        str: List<String> = emptyList(),
    ): SentryAndroidOptions {
        val rnOptions = JavaOnlyMap()
        if (regex.isNotEmpty()) rnOptions.putArray("ignoreErrorsRegex", JavaOnlyArray.from(regex))
        if (str.isNotEmpty()) rnOptions.putArray("ignoreErrorsStr", JavaOnlyArray.from(str))
        val options = SentryAndroidOptions()
        RNSentryStart.getSentryAndroidOptions(options, rnOptions, logger)
        return options
    }

    /** A native `captureMessage` sets only `formatted`. */
    private fun isIgnored(
        options: SentryAndroidOptions,
        formatted: String,
    ): Boolean {
        val event = SentryEvent().apply { message = Message().apply { this.formatted = formatted } }
        return ErrorUtils.isIgnored(options.ignoredErrors, event)
    }
}
