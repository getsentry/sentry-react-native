package io.sentry.react

import com.facebook.react.bridge.JavaOnlyArray
import com.facebook.react.bridge.JavaOnlyMap
import io.sentry.ILogger
import io.sentry.android.core.SentryAndroidOptions
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.junit.runners.JUnit4
import org.mockito.Mockito.mock

@RunWith(JUnit4::class)
class RNSentryWebViewTracingOptionsTest {
    @Test
    fun `sets the allowed hosts from the webViewTracing option`() {
        val options = SentryAndroidOptions()
        val rnOptions =
            JavaOnlyMap.of(
                "webViewTracing",
                JavaOnlyMap.of("allowedHosts", JavaOnlyArray.of("example.com", "app.example.org")),
            )

        RNSentryStart.configureWebViewTracing(options, rnOptions)

        assertEquals(listOf("example.com", "app.example.org"), options.webViewTracing.allowedHosts)
    }

    @Test
    fun `ignores allowed hosts that are not strings`() {
        val options = SentryAndroidOptions()
        val rnOptions =
            JavaOnlyMap.of(
                "webViewTracing",
                JavaOnlyMap.of("allowedHosts", JavaOnlyArray.of("example.com", 42, true, null)),
            )

        RNSentryStart.configureWebViewTracing(options, rnOptions)

        assertEquals(listOf("example.com"), options.webViewTracing.allowedHosts)
    }

    @Test
    fun `leaves the allowed hosts empty when the option is missing`() {
        val options = SentryAndroidOptions()

        RNSentryStart.configureWebViewTracing(options, JavaOnlyMap.of())

        assertTrue(options.webViewTracing.allowedHosts.isEmpty())
    }

    @Test
    fun `leaves the allowed hosts empty when the option is not a map`() {
        val options = SentryAndroidOptions()

        RNSentryStart.configureWebViewTracing(options, JavaOnlyMap.of("webViewTracing", "example.com"))

        assertTrue(options.webViewTracing.allowedHosts.isEmpty())
    }

    @Test
    fun `leaves the allowed hosts empty when allowedHosts is not an array`() {
        val options = SentryAndroidOptions()
        val rnOptions =
            JavaOnlyMap.of("webViewTracing", JavaOnlyMap.of("allowedHosts", "example.com"))

        RNSentryStart.configureWebViewTracing(options, rnOptions)

        assertTrue(options.webViewTracing.allowedHosts.isEmpty())
    }

    @Test
    fun `sets the allowed hosts when starting from the React Native options`() {
        val options = SentryAndroidOptions()
        val rnOptions =
            JavaOnlyMap.of(
                "dsn",
                "https://abc@def.ingest.sentry.io/1234567",
                "webViewTracing",
                JavaOnlyMap.of("allowedHosts", JavaOnlyArray.of("example.com")),
            )

        RNSentryStart.getSentryAndroidOptions(options, rnOptions, mock(ILogger::class.java))

        assertEquals(listOf("example.com"), options.webViewTracing.allowedHosts)
    }
}
