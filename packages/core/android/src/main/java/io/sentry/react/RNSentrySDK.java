package io.sentry.react;

import android.content.Context;
import com.facebook.react.bridge.ReadableMap;
import io.sentry.ILogger;
import io.sentry.Sentry;
import io.sentry.SentryLevel;
import io.sentry.android.core.AndroidLogger;
import io.sentry.android.core.SentryAndroidOptions;
import java.util.concurrent.atomic.AtomicReference;
import org.jetbrains.annotations.NotNull;
import org.jetbrains.annotations.Nullable;
import org.json.JSONObject;

public final class RNSentrySDK {
  private static final String CONFIGURATION_FILE = "sentry.options.json";
  private static final String NAME = "RNSentrySDK";

  private static final ILogger logger = new AndroidLogger(NAME);

  // The configuration of the last native init. It is not part of the JS options, so a start
  // requested from JS has to apply it again. Atomic because the two starts can come from different
  // threads.
  private static final AtomicReference<Sentry.OptionsConfiguration<SentryAndroidOptions>>
      nativeConfiguration = new AtomicReference<>();

  private RNSentrySDK() {
    throw new AssertionError("Utility class should not be instantiated");
  }

  static void init(
      @NotNull final Context context,
      @NotNull Sentry.OptionsConfiguration<SentryAndroidOptions> configuration,
      @NotNull String configurationFile,
      @NotNull ILogger logger) {
    nativeConfiguration.set(configuration);
    try {
      JSONObject jsonObject =
          RNSentryJsonUtils.getOptionsFromConfigurationFile(context, configurationFile, logger);
      if (jsonObject == null) {
        RNSentryStart.startWithConfiguration(context, configuration);
        return;
      }
      ReadableMap rnOptions = RNSentryJsonConverter.convertToWritable(jsonObject);
      if (rnOptions == null) {
        RNSentryStart.startWithConfiguration(context, configuration);
        return;
      }
      RNSentryStart.startWithOptions(context, rnOptions, configuration, logger);
    } catch (Exception e) {
      logger.log(
          SentryLevel.ERROR, "Failed to start Sentry with options from configuration file.", e);
      throw new RuntimeException("Failed to initialize Sentry's React Native SDK", e);
    }
  }

  /**
   * Applies the configuration of the last native init, if there was one, to the options of a start
   * requested from JS.
   */
  static void applyNativeConfiguration(@NotNull SentryAndroidOptions options) {
    final @Nullable Sentry.OptionsConfiguration<SentryAndroidOptions> configuration =
        nativeConfiguration.get();
    if (configuration != null) {
      configuration.configure(options);
    }
  }

  /**
   * @experimental Start the Native Android SDK with the provided configuration options. Uses as a
   *     base configurations the `sentry.options.json` configuration file if it exists.
   *     <p>The configuration is kept and applied again, after the JS options, each time
   *     `Sentry.init` in JS restarts the Native Android SDK. That call can come from a different
   *     thread.
   * @param context Android Context
   * @param configuration configuration options
   */
  public static void init(
      @NotNull final Context context,
      @NotNull Sentry.OptionsConfiguration<SentryAndroidOptions> configuration) {
    init(context, configuration, CONFIGURATION_FILE, logger);
  }

  /**
   * @experimental Start the Native Android SDK with options from `sentry.options.json`
   *     configuration file.
   * @param context Android Context
   */
  public static void init(@NotNull final Context context) {
    init(context, options -> {}, CONFIGURATION_FILE, logger);
  }
}
