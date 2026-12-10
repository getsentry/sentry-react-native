package io.sentry.react

import io.sentry.Sentry
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class RNSentryModuleImplFeatureFlagsTest {
    private lateinit var module: RNSentryModuleImpl

    @Before
    fun setUp() {
        Sentry.init { it.dsn = "https://key@sentry.io/123" }
        module = RNSentryModuleImpl(Utils.makeReactContextMock())
    }

    @After
    fun tearDown() {
        Sentry.close()
    }

    @Test
    fun `clearFeatureFlags removes the flags from the scope`() {
        module.addFeatureFlag("old-flag", true)
        assertEquals(listOf("old-flag"), flagNames())

        module.clearFeatureFlags()

        assertEquals(emptyList<String>(), flagNames())
    }

    @Test
    fun `flags added after clearFeatureFlags are kept`() {
        module.addFeatureFlag("old-flag", true)
        module.clearFeatureFlags()
        module.addFeatureFlag("new-flag", false)

        assertEquals(listOf("new-flag"), flagNames())
    }

    private fun flagNames(): List<String> {
        var names = emptyList<String>()
        Sentry.configureScope { scope ->
            names = scope.featureFlags?.values?.map { it.flag } ?: emptyList()
        }
        return names
    }
}
