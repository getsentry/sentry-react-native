package io.sentry.react

import com.facebook.react.bridge.JavaOnlyArray
import com.facebook.react.bridge.JavaOnlyMap
import io.sentry.ILogger
import io.sentry.SentryEvent
import io.sentry.SentryLevel
import io.sentry.protocol.Message
import io.sentry.protocol.SentryException
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.junit.runners.JUnit4
import org.mockito.kotlin.any
import org.mockito.kotlin.eq
import org.mockito.kotlin.mock
import org.mockito.kotlin.verify

@RunWith(JUnit4::class)
class RNSentryIgnoreErrorsTest {
    private val logger: ILogger = mock()

    @Test
    fun `fromOptions returns null without ignoreErrors options`() {
        assertNull(RNSentryIgnoreErrors.fromOptions(JavaOnlyMap.of(), logger))
    }

    @Test
    fun `string patterns match a message that contains them`() {
        val ignoreErrors = ignoreErrors(str = listOf("DropThisError"))

        assertTrue(ignoreErrors.isIgnored(messageEvent("A DropThisError happened")))
        assertFalse(ignoreErrors.isIgnored(messageEvent("Keep this message")))
    }

    @Test
    fun `string patterns match regex special characters literally`() {
        val ignoreErrors = ignoreErrors(str = listOf("I like chocolate (and tomato).", "Error*WithStar"))

        assertTrue(ignoreErrors.isIgnored(messageEvent(" I like chocolate (and tomato). And vanilla.")))
        assertFalse(ignoreErrors.isIgnored(messageEvent("I like chocolate and tomato")))
        assertTrue(ignoreErrors.isIgnored(messageEvent("Error*WithStar")))
        assertFalse(ignoreErrors.isIgnored(messageEvent("ErrorWithStar")))
    }

    @Test
    fun `regex patterns match anywhere in the text`() {
        val ignoreErrors = ignoreErrors(regex = listOf("^TypeError", "failed$"))

        assertTrue(ignoreErrors.isIgnored(messageEvent("TypeError: undefined is not a function")))
        assertTrue(ignoreErrors.isIgnored(messageEvent("The request failed")))
        assertFalse(ignoreErrors.isIgnored(messageEvent("Not a TypeError")))
        assertFalse(ignoreErrors.isIgnored(messageEvent("failed request")))
    }

    @Test
    fun `patterns match a multi-line text`() {
        val ignoreErrors = ignoreErrors(regex = listOf("^Second line", "Foo.Bar"), str = listOf("DropThisError"))

        assertTrue(ignoreErrors.isIgnored(messageEvent("First line\nDropThisError\nThird line")))
        assertTrue(ignoreErrors.isIgnored(messageEvent("Second line\nmore")))
        // Like in JS, `.` doesn't match a line break.
        assertFalse(ignoreErrors.isIgnored(messageEvent("Foo\nBar")))
    }

    @Test
    fun `patterns match the message template`() {
        val ignoreErrors = ignoreErrors(str = listOf("User %s failed"))
        val event = SentryEvent().apply { message = Message().apply { message = "User %s failed" } }

        assertTrue(ignoreErrors.isIgnored(event))
    }

    @Test
    fun `patterns match the exception value and type with value`() {
        val ignoreErrors = ignoreErrors(regex = listOf("^IllegalStateException: Boom$"), str = listOf("DropThisError"))

        assertTrue(ignoreErrors.isIgnored(exceptionEvent("IllegalStateException", "java.lang", "Boom")))
        assertTrue(ignoreErrors.isIgnored(exceptionEvent("RuntimeException", "java.lang", "DropThisError: native")))
        assertFalse(ignoreErrors.isIgnored(exceptionEvent("RuntimeException", "java.lang", "Keep this exception")))
    }

    @Test
    fun `patterns don't match the exception module`() {
        val ignoreErrors = ignoreErrors(str = listOf("sentry", "java"))
        val anr = exceptionEvent("ApplicationNotResponding", "io.sentry.android.core", "Background ANR")

        assertFalse(ignoreErrors.isIgnored(anr))
        assertFalse(ignoreErrors.isIgnored(exceptionEvent("IOException", "java.io", "Disk full")))
    }

    @Test
    fun `patterns don't match the type of an exception without a value`() {
        val ignoreErrors = ignoreErrors(str = listOf("IllegalState"))

        assertFalse(ignoreErrors.isIgnored(exceptionEvent("IllegalStateException", "java.lang", null)))
    }

    @Test
    fun `patterns match only the last exception, the one that was thrown`() {
        val ignoreErrors = ignoreErrors(str = listOf("Root cause"))
        val cause =
            SentryException().apply {
                type = "IOException"
                value = "Root cause"
            }
        val thrown =
            SentryException().apply {
                type = "RuntimeException"
                value = "Wrapper"
            }
        val event = SentryEvent().apply { exceptions = listOf(cause, thrown) }

        assertFalse(ignoreErrors.isIgnored(event))
    }

    @Test
    fun `patterns match the throwable when the exceptions are not set`() {
        val ignoreErrors = ignoreErrors(str = listOf("IllegalStateException: Boom"))

        assertTrue(ignoreErrors.isIgnored(SentryEvent(IllegalStateException("Boom"))))
        assertFalse(ignoreErrors.isIgnored(SentryEvent(IllegalStateException())))
    }

    @Test
    fun `an invalid regex is skipped and logged`() {
        val ignoreErrors = ignoreErrors(regex = listOf("[unclosed", "^Valid"))

        assertTrue(ignoreErrors.isIgnored(messageEvent("Valid message")))
        assertFalse(ignoreErrors.isIgnored(messageEvent("[unclosed")))
        verify(logger).log(eq(SentryLevel.WARNING), any<String>(), any<Throwable>())
    }

    @Test
    fun `an event is kept when matching throws`() {
        // Java's regex engine is recursive: this pattern overflows the stack on a long message.
        val ignoreErrors = ignoreErrors(regex = listOf("(a|b)*c"))
        val longMessage = "ab".repeat(500_000)

        assertFalse(ignoreErrors.isIgnored(messageEvent(longMessage)))
        verify(logger).log(eq(SentryLevel.ERROR), any<String>(), any<Throwable>())
    }

    @Test
    fun `fromOptions ignores patterns that are not an array`() {
        val rnOptions = JavaOnlyMap.of("ignoreErrorsStr", "DropThisError", "ignoreErrorsRegex", true)

        assertNull(RNSentryIgnoreErrors.fromOptions(rnOptions, logger))
    }

    @Test
    fun `fromOptions skips entries that are not strings`() {
        val rnOptions =
            JavaOnlyMap.of(
                "ignoreErrorsStr",
                JavaOnlyArray.of(1, null, "DropThisError"),
                "ignoreErrorsRegex",
                JavaOnlyArray.of(true, "^Foo"),
            )

        val ignoreErrors = RNSentryIgnoreErrors.fromOptions(rnOptions, logger)!!

        assertTrue(ignoreErrors.isIgnored(messageEvent("A DropThisError happened")))
        assertTrue(ignoreErrors.isIgnored(messageEvent("Foo happened")))
        assertFalse(ignoreErrors.isIgnored(messageEvent("1")))
    }

    private fun ignoreErrors(
        regex: List<String> = emptyList(),
        str: List<String> = emptyList(),
    ): RNSentryIgnoreErrors {
        val rnOptions = JavaOnlyMap()
        if (regex.isNotEmpty()) rnOptions.putArray("ignoreErrorsRegex", JavaOnlyArray.from(regex))
        if (str.isNotEmpty()) rnOptions.putArray("ignoreErrorsStr", JavaOnlyArray.from(str))
        return RNSentryIgnoreErrors.fromOptions(rnOptions, logger)!!
    }

    /** A native `captureMessage` sets only `formatted`. */
    private fun messageEvent(formatted: String): SentryEvent =
        SentryEvent().apply {
            message =
                Message().apply { this.formatted = formatted }
        }

    private fun exceptionEvent(
        type: String,
        module: String,
        value: String?,
    ): SentryEvent =
        SentryEvent().apply {
            exceptions =
                listOf(
                    SentryException().apply {
                        this.type = type
                        this.module = module
                        this.value = value
                    },
                )
        }
}
