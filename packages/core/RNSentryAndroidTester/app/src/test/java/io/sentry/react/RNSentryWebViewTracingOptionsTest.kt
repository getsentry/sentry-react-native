package io.sentry.react

import com.facebook.react.bridge.JavaOnlyArray
import com.facebook.react.bridge.JavaOnlyMap
import io.sentry.ILogger
import io.sentry.android.core.SentryAndroidOptions
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.junit.runners.JUnit4
import org.mockito.Mockito.mock

/**
 * `webViewTracing` is applied in JS by the WebView wrapper of the Metro config. The Android SDK
 * must not get the hosts, or its own automatic propagation would inject a second script into the
 * same pages.
 */
@RunWith(JUnit4::class)
class RNSentryWebViewTracingOptionsTest {
    @Test
    fun `does not enable the native WebView trace propagation`() {
        val options = SentryAndroidOptions()
        val rnOptions =
            JavaOnlyMap.of(
                "dsn",
                "https://abc@def.ingest.sentry.io/1234567",
                "webViewTracing",
                JavaOnlyMap.of("allowedHosts", JavaOnlyArray.of("example.com")),
            )

        RNSentryStart.getSentryAndroidOptions(options, rnOptions, mock(ILogger::class.java))

        assertTrue(options.webViewTracing.allowedHosts.isEmpty())
    }
}
