package io.sentry.react;

import android.app.Activity;
import android.content.Context;
import com.facebook.react.bridge.ReadableArray;
import com.facebook.react.bridge.ReadableMap;
import com.facebook.react.bridge.ReadableType;
import com.facebook.react.common.JavascriptException;
import io.sentry.ILogger;
import io.sentry.ProfileLifecycle;
import io.sentry.ScreenshotStrategyType;
import io.sentry.Sentry;
import io.sentry.SentryEvent;
import io.sentry.SentryLevel;
import io.sentry.SentryOptions.BeforeSendCallback;
import io.sentry.SentryReplayOptions;
import io.sentry.UncaughtExceptionHandlerIntegration;
import io.sentry.android.core.AnrIntegration;
import io.sentry.android.core.BuildConfig;
import io.sentry.android.core.CurrentActivityHolder;
import io.sentry.android.core.NdkIntegration;
import io.sentry.android.core.SentryAndroid;
import io.sentry.android.core.SentryAndroidOptions;
import io.sentry.android.core.SentryScreenshotOptions;
import io.sentry.android.core.internal.util.ScreenshotMasking;
import io.sentry.protocol.SdkVersion;
import io.sentry.react.replay.RNSentryReplayMask;
import io.sentry.react.replay.RNSentryReplayUnmask;
import java.net.URI;
import java.net.URISyntaxException;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Pattern;
import org.jetbrains.annotations.NotNull;
import org.jetbrains.annotations.Nullable;

final class RNSentryStart {

  // Renders <Text> by default since React Native 0.89. It is a ViewGroup that draws the text
  // itself, so the android.widget.TextView match behind maskAllText does not cover it.
  private static final String PREPARED_LAYOUT_TEXT_VIEW_CLASS =
      "com.facebook.react.views.text.PreparedLayoutTextView";

  private RNSentryStart() {
    throw new AssertionError("Utility class should not be instantiated");
  }

  static void startWithConfiguration(
      @NotNull final Context context,
      @NotNull Sentry.OptionsConfiguration<SentryAndroidOptions> configuration) {
    Sentry.OptionsConfiguration<SentryAndroidOptions> defaults =
        options -> updateWithReactDefaults(options, null);
    RNSentryCompositeOptionsConfiguration compositeConfiguration =
        new RNSentryCompositeOptionsConfiguration(
            defaults, configuration, RNSentryStart::updateWithReactFinals);
    SentryAndroid.init(context, compositeConfiguration);
  }

  static void startWithOptions(
      @NotNull final Context context,
      @NotNull final ReadableMap rnOptions,
      @NotNull Sentry.OptionsConfiguration<SentryAndroidOptions> configuration,
      @NotNull ILogger logger) {
    startWithOptions(context, rnOptions, null, configuration, logger);
  }

  static void startWithOptions(
      @NotNull final Context context,
      @NotNull final ReadableMap rnOptions,
      @Nullable Activity currentActivity,
      @NotNull ILogger logger) {
    startWithOptions(context, rnOptions, currentActivity, options -> {}, logger);
  }

  static void startWithOptions(
      @NotNull final Context context,
      @NotNull final ReadableMap rnOptions,
      @Nullable Activity currentActivity,
      @NotNull Sentry.OptionsConfiguration<SentryAndroidOptions> configuration,
      @NotNull ILogger logger) {
    @Nullable
    String jsSdkVersion = rnOptions.hasKey("sdkVersion") ? rnOptions.getString("sdkVersion") : null;
    Sentry.OptionsConfiguration<SentryAndroidOptions> defaults =
        options -> updateWithReactDefaults(options, currentActivity, jsSdkVersion);
    Sentry.OptionsConfiguration<SentryAndroidOptions> rnConfigurationOptions =
        options -> getSentryAndroidOptions(options, rnOptions, logger);
    RNSentryCompositeOptionsConfiguration compositeConfiguration =
        new RNSentryCompositeOptionsConfiguration(
            rnConfigurationOptions, defaults, configuration, RNSentryStart::updateWithReactFinals);
    SentryAndroid.init(context, compositeConfiguration);
  }

  static void getSentryAndroidOptions(
      @NotNull SentryAndroidOptions options,
      @NotNull ReadableMap rnOptions,
      @NotNull ILogger logger) {
    if (rnOptions.hasKey("debug") && rnOptions.getBoolean("debug")) {
      options.setDebug(true);
    }
    if (rnOptions.hasKey("dsn") && rnOptions.getString("dsn") != null) {
      String dsn = rnOptions.getString("dsn");
      logger.log(SentryLevel.INFO, String.format("Starting with DSN: '%s'", dsn));
      options.setDsn(dsn);
    } else {
      // SentryAndroid needs an empty string fallback for the dsn.
      options.setDsn("");
    }
    if (rnOptions.hasKey("sampleRate")) {
      options.setSampleRate(rnOptions.getDouble("sampleRate"));
    }
    if (rnOptions.hasKey("sendClientReports")) {
      options.setSendClientReports(rnOptions.getBoolean("sendClientReports"));
    }
    if (rnOptions.hasKey("maxBreadcrumbs")) {
      options.setMaxBreadcrumbs(rnOptions.getInt("maxBreadcrumbs"));
    }
    if (rnOptions.hasKey("maxCacheItems")) {
      options.setMaxCacheItems(rnOptions.getInt("maxCacheItems"));
    }
    if (rnOptions.hasKey("environment") && rnOptions.getString("environment") != null) {
      options.setEnvironment(rnOptions.getString("environment"));
    }
    if (rnOptions.hasKey("release") && rnOptions.getString("release") != null) {
      options.setRelease(rnOptions.getString("release"));
    }
    if (rnOptions.hasKey("dist") && rnOptions.getString("dist") != null) {
      options.setDist(rnOptions.getString("dist"));
    }
    if (rnOptions.hasKey("enableAutoSessionTracking")) {
      options.setEnableAutoSessionTracking(rnOptions.getBoolean("enableAutoSessionTracking"));
    }
    if (rnOptions.hasKey("sessionTrackingIntervalMillis")) {
      options.setSessionTrackingIntervalMillis(rnOptions.getInt("sessionTrackingIntervalMillis"));
    }
    if (rnOptions.hasKey("shutdownTimeout")) {
      options.setShutdownTimeoutMillis(rnOptions.getInt("shutdownTimeout"));
    }
    if (rnOptions.hasKey("enableNdkScopeSync")) {
      options.setEnableScopeSync(rnOptions.getBoolean("enableNdkScopeSync"));
    }
    if (rnOptions.hasKey("attachStacktrace")) {
      options.setAttachStacktrace(rnOptions.getBoolean("attachStacktrace"));
    }
    if (rnOptions.hasKey("attachThreads")) {
      // JS use top level stacktrace and android attaches Threads which hides them so
      // by default we hide.
      options.setAttachThreads(rnOptions.getBoolean("attachThreads"));
    }
    if (rnOptions.hasKey("attachScreenshot")) {
      options.setAttachScreenshot(rnOptions.getBoolean("attachScreenshot"));
    }
    configureScreenshotMasking(
        options.getScreenshot(),
        rnOptions.hasKey("screenshot") ? rnOptions.getMap("screenshot") : null,
        ScreenshotMasking.isAvailable(logger));
    if (rnOptions.hasKey("attachViewHierarchy")) {
      options.setAttachViewHierarchy(rnOptions.getBoolean("attachViewHierarchy"));
    }
    if (rnOptions.hasKey("sendDefaultPii")) {
      options.setSendDefaultPii(rnOptions.getBoolean("sendDefaultPii"));
    }
    if (rnOptions.hasKey("strictTraceContinuation")) {
      options.setStrictTraceContinuation(rnOptions.getBoolean("strictTraceContinuation"));
    }
    if (rnOptions.hasKey("orgId")) {
      if (rnOptions.getType("orgId") == ReadableType.String) {
        options.setOrgId(rnOptions.getString("orgId"));
      } else if (rnOptions.getType("orgId") == ReadableType.Number) {
        options.setOrgId(String.valueOf((long) rnOptions.getDouble("orgId")));
      }
    }
    if (rnOptions.hasKey("maxQueueSize")) {
      options.setMaxQueueSize(rnOptions.getInt("maxQueueSize"));
    }
    if (rnOptions.hasKey("enableNdk")) {
      options.setEnableNdk(rnOptions.getBoolean("enableNdk"));
    }
    if (rnOptions.hasKey("enableLogs")) {
      options.getLogs().setEnabled(rnOptions.getBoolean("enableLogs"));
    }
    if (rnOptions.hasKey("enableTombstone")) {
      options.setTombstoneEnabled(rnOptions.getBoolean("enableTombstone"));
    }
    if (rnOptions.hasKey("enableHistoricalTombstoneReporting")) {
      options.setReportHistoricalTombstones(
          rnOptions.getBoolean("enableHistoricalTombstoneReporting"));
    }
    if (rnOptions.hasKey("enableAnrFingerprinting")) {
      options.setEnableAnrFingerprinting(rnOptions.getBoolean("enableAnrFingerprinting"));
    }
    if (rnOptions.hasKey("anrProfilingSampleRate")
        && rnOptions.getType("anrProfilingSampleRate") == ReadableType.Number) {
      options.setAnrProfilingSampleRate(rnOptions.getDouble("anrProfilingSampleRate"));
    }
    if (rnOptions.hasKey("enableNdkAppHangTracking")) {
      options.setEnableNdkAppHangTracking(rnOptions.getBoolean("enableNdkAppHangTracking"));
    }
    if (rnOptions.hasKey("ndkAppHangTimeoutIntervalMillis")) {
      options.setNdkAppHangTimeoutIntervalMillis(
          rnOptions.getInt("ndkAppHangTimeoutIntervalMillis"));
    }
    if (rnOptions.hasKey("enableNetworkEventBreadcrumbs")) {
      options.setEnableNetworkEventBreadcrumbs(
          rnOptions.getBoolean("enableNetworkEventBreadcrumbs"));
    }
    if (rnOptions.hasKey("enableActivityLifecycleBreadcrumbs")) {
      options.setEnableActivityLifecycleBreadcrumbs(
          rnOptions.getBoolean("enableActivityLifecycleBreadcrumbs"));
    }
    if (rnOptions.hasKey("enableAppLifecycleBreadcrumbs")) {
      options.setEnableAppLifecycleBreadcrumbs(
          rnOptions.getBoolean("enableAppLifecycleBreadcrumbs"));
    }
    if (rnOptions.hasKey("enableSystemEventBreadcrumbs")) {
      options.setEnableSystemEventBreadcrumbs(rnOptions.getBoolean("enableSystemEventBreadcrumbs"));
    }
    if (rnOptions.hasKey("enableAppComponentBreadcrumbs")) {
      options.setEnableAppComponentBreadcrumbs(
          rnOptions.getBoolean("enableAppComponentBreadcrumbs"));
    }
    if (rnOptions.hasKey("enableUserInteractionBreadcrumbs")) {
      options.setEnableUserInteractionBreadcrumbs(
          rnOptions.getBoolean("enableUserInteractionBreadcrumbs"));
    }
    if (rnOptions.hasKey("spotlight")) {
      if (rnOptions.getType("spotlight") == ReadableType.Boolean) {
        options.setEnableSpotlight(rnOptions.getBoolean("spotlight"));
        if (rnOptions.hasKey("defaultSidecarUrl")) {
          options.setSpotlightConnectionUrl(rnOptions.getString("defaultSidecarUrl"));
        }
      } else if (rnOptions.getType("spotlight") == ReadableType.String) {
        options.setEnableSpotlight(true);
        options.setSpotlightConnectionUrl(rnOptions.getString("spotlight"));
      }
    }

    SentryReplayOptions replayOptions = getReplayOptions(rnOptions);
    options.setSessionReplay(replayOptions);
    if (isReplayEnabled(replayOptions) && ScreenshotMasking.isAvailable(logger)) {
      options.getReplayController().setBreadcrumbConverter(new RNSentryReplayBreadcrumbConverter());
    }

    // Configure Android UI Profiling
    configureAndroidProfiling(options, rnOptions, logger);

    // Exclude Dev Server and Sentry Dsn request from Breadcrumbs
    String dsn = rnOptions.hasKey("dsn") ? getURLFromDSN(rnOptions.getString("dsn")) : null;
    String devServerUrl =
        rnOptions.hasKey("devServerUrl") ? rnOptions.getString("devServerUrl") : null;
    options.setBeforeBreadcrumb(
        (breadcrumb, hint) -> {
          Object urlObject = breadcrumb.getData("url");
          String url = urlObject instanceof String ? (String) urlObject : "";
          if ("http".equals(breadcrumb.getType())
              && ((dsn != null && url.startsWith(dsn))
                  || (devServerUrl != null && url.startsWith(devServerUrl)))) {
            return null;
          }
          return breadcrumb;
        });

    if (rnOptions.hasKey("enableNativeCrashHandling")
        && !rnOptions.getBoolean("enableNativeCrashHandling")) {
      options
          .getIntegrations()
          .removeIf(
              integration ->
                  integration instanceof UncaughtExceptionHandlerIntegration
                      || integration instanceof AnrIntegration
                      || integration instanceof NdkIntegration);
    }
    setIgnoredErrors(options, rnOptions);
    logger.log(
        SentryLevel.INFO, String.format("Native Integrations '%s'", options.getIntegrations()));
  }

  /**
   * Adds the JS `ignoreErrors` patterns, which the JS layer splits into regex and string. They are
   * added to, not replacing, ignored errors set before, for example in the manifest.
   */
  private static void setIgnoredErrors(
      @NotNull SentryAndroidOptions options, @NotNull ReadableMap rnOptions) {
    final @Nullable ReadableArray regErrors =
        rnOptions.hasKey("ignoreErrorsRegex") ? rnOptions.getArray("ignoreErrorsRegex") : null;
    final @Nullable ReadableArray strErrors =
        rnOptions.hasKey("ignoreErrorsStr") ? rnOptions.getArray("ignoreErrorsStr") : null;

    if (regErrors != null) {
      for (int i = 0; i < regErrors.size(); i++) {
        options.addIgnoredError(matchAnywhere("(?:" + regErrors.getString(i) + ")"));
      }
    }
    if (strErrors != null) {
      for (int i = 0; i < strErrors.size(); i++) {
        options.addIgnoredError(matchAnywhere(Pattern.quote(strErrors.getString(i))));
      }
    }
  }

  // sentry-java matches the whole text, but JS matches anywhere in it, across lines too. `[\s\S]`
  // instead of the `(?s)` flag keeps `.` in the user's regex from matching line breaks, as in JS.
  private static @NotNull String matchAnywhere(@NotNull String pattern) {
    return "[\\s\\S]*" + pattern + "[\\s\\S]*";
  }

  private static void configureAndroidProfiling(
      @NotNull SentryAndroidOptions options,
      @NotNull ReadableMap rnOptions,
      @NotNull ILogger logger) {
    if (!rnOptions.hasKey("_experiments")) {
      return;
    }

    @Nullable final ReadableMap experiments = rnOptions.getMap("_experiments");
    if (experiments == null || !experiments.hasKey("profilingOptions")) {
      return;
    }

    @Nullable final ReadableMap profilingOptions = experiments.getMap("profilingOptions");
    if (profilingOptions == null) {
      return;
    }

    // Set profile session sample rate
    if (profilingOptions.hasKey("profileSessionSampleRate")) {
      if (profilingOptions.getType("profileSessionSampleRate") == ReadableType.Number) {
        final double profileSessionSampleRate =
            profilingOptions.getDouble("profileSessionSampleRate");
        options.setProfileSessionSampleRate(profileSessionSampleRate);
        logger.log(
            SentryLevel.INFO,
            String.format(
                "UI Profiling profileSessionSampleRate set to: %.2f", profileSessionSampleRate));
      } else {
        logger.log(
            SentryLevel.WARNING,
            "UI Profiling profileSessionSampleRate must be a number, ignoring invalid value");
      }
    }

    // Native tracing is off, so JS drives both lifecycles through startProfiler/stopProfiler.
    options.setProfileLifecycle(ProfileLifecycle.MANUAL);

    // Set start on app start
    if (profilingOptions.hasKey("startOnAppStart")) {
      if (profilingOptions.getType("startOnAppStart") == ReadableType.Boolean) {
        final boolean startOnAppStart = profilingOptions.getBoolean("startOnAppStart");
        options.setStartProfilerOnAppStart(startOnAppStart);
        logger.log(
            SentryLevel.INFO,
            String.format("UI Profiling startOnAppStart set to %b", startOnAppStart));
      } else {
        logger.log(
            SentryLevel.WARNING,
            "UI Profiling startOnAppStart must be a boolean, ignoring invalid value");
      }
    }
  }

  /**
   * This function updates the options with RNSentry defaults. These default can be overwritten by
   * users during manual native initialization.
   */
  static void updateWithReactDefaults(
      @NotNull SentryAndroidOptions options, @Nullable Activity currentActivity) {
    updateWithReactDefaults(options, currentActivity, null);
  }

  static void updateWithReactDefaults(
      @NotNull SentryAndroidOptions options,
      @Nullable Activity currentActivity,
      @Nullable String jsSdkVersion) {
    @Nullable SdkVersion sdkVersion = options.getSdkVersion();
    if (sdkVersion == null) {
      sdkVersion = new SdkVersion(RNSentryVersion.ANDROID_SDK_NAME, BuildConfig.VERSION_NAME);
    } else {
      sdkVersion.setName(RNSentryVersion.ANDROID_SDK_NAME);
    }
    sdkVersion.addPackage(
        RNSentryVersion.REACT_NATIVE_SDK_PACKAGE_NAME,
        RNSentryVersion.REACT_NATIVE_SDK_PACKAGE_VERSION);
    if (jsSdkVersion != null
        && !jsSdkVersion.equals(RNSentryVersion.REACT_NATIVE_SDK_PACKAGE_VERSION)) {
      sdkVersion.addPackage(RNSentryVersion.REACT_NATIVE_SDK_PACKAGE_NAME + ":ota", jsSdkVersion);
    }

    options.setSentryClientName(sdkVersion.getName() + "/" + sdkVersion.getVersion());
    options.setNativeSdkName(RNSentryVersion.NATIVE_SDK_NAME);
    options.setSdkVersion(sdkVersion);

    // Tracing is only enabled in JS to avoid duplicate navigation spans
    options.setTracesSampleRate(null);
    options.setTracesSampler(null);

    // React native internally throws a JavascriptException.
    // we want to ignore it on the native side to avoid sending it twice.
    options.addIgnoredExceptionForType(JavascriptException.class);

    setCurrentActivity(currentActivity);
  }

  /**
   * This function updates options with changes RNSentry users should not change and so this is
   * applied after the configureOptions callback during manual native initialization.
   */
  static void updateWithReactFinals(@NotNull SentryAndroidOptions options) {
    BeforeSendCallback userBeforeSend = options.getBeforeSend();
    options.setBeforeSend(
        (event, hint) -> {
          setEventOriginTag(event);
          // Note: In Sentry Android SDK v7, native SDK packages/integrations are already
          // included in the SDK version set during initialization, so no need to copy them here.
          if (userBeforeSend != null) {
            return userBeforeSend.execute(event, hint);
          }
          return event;
        });
  }

  private static void setCurrentActivity(Activity currentActivity) {
    final CurrentActivityHolder currentActivityHolder = CurrentActivityHolder.getInstance();
    if (currentActivity != null) {
      currentActivityHolder.setActivity(currentActivity);
    }
  }

  private static boolean isReplayEnabled(SentryReplayOptions replayOptions) {
    return replayOptions.getSessionSampleRate() != null
        || replayOptions.getOnErrorSampleRate() != null;
  }

  /**
   * Masking is enabled by default, as documented in the JS options, while the native Android SDK
   * leaves it off until its next major. Package-private for unit testing.
   */
  static void configureScreenshotMasking(
      final @NotNull SentryScreenshotOptions screenshot,
      final @Nullable ReadableMap rnScreenshotOptions,
      final boolean isReplayAvailable) {
    final boolean maskAllText =
        rnScreenshotOptions == null
            || !rnScreenshotOptions.hasKey("maskAllText")
            || rnScreenshotOptions.getBoolean("maskAllText");
    final boolean maskAllImages =
        rnScreenshotOptions == null
            || !rnScreenshotOptions.hasKey("maskAllImages")
            || rnScreenshotOptions.getBoolean("maskAllImages");
    screenshot.setMaskAllText(maskAllText);
    screenshot.setMaskAllImages(maskAllImages);
    if (maskAllText) {
      screenshot.addMaskViewClass(PREPARED_LAYOUT_TEXT_VIEW_CLASS);
    }
    if (maskAllImages) {
      screenshot.addMaskViewClass("com.horcrux.svg.SvgView"); // react-native-svg
    }

    if (rnScreenshotOptions != null && rnScreenshotOptions.hasKey("maskedViewClasses")) {
      @Nullable
      final ReadableArray maskedClasses = rnScreenshotOptions.getArray("maskedViewClasses");
      if (maskedClasses != null) {
        for (int i = 0; i < maskedClasses.size(); i++) {
          screenshot.addMaskViewClass(maskedClasses.getString(i));
        }
      }
    }
    if (rnScreenshotOptions != null && rnScreenshotOptions.hasKey("unmaskedViewClasses")) {
      @Nullable
      final ReadableArray unmaskedClasses = rnScreenshotOptions.getArray("unmaskedViewClasses");
      if (unmaskedClasses != null) {
        for (int i = 0; i < unmaskedClasses.size(); i++) {
          screenshot.addUnmaskViewClass(unmaskedClasses.getString(i));
        }
      }
    }

    // Honor <Sentry.Mask> and <Sentry.Unmask> in error screenshots, the same as in Session Replay.
    // Setting the mask container also turns masking on, which needs the replay module. Without it
    // no screenshot is taken at all, so skip it to keep the masking opt-out working.
    if (isReplayAvailable) {
      screenshot.setMaskViewContainerClass(RNSentryReplayMask.class.getName());
      screenshot.setUnmaskViewContainerClass(RNSentryReplayUnmask.class.getName());
    }
  }

  // Package-private for unit testing (see RNSentryReplayOptionsTest), matching the other
  // testable static helpers in this class.
  static SentryReplayOptions getReplayOptions(@NotNull ReadableMap rnOptions) {
    final SdkVersion replaySdkVersion =
        new SdkVersion(
            RNSentryVersion.REACT_NATIVE_SDK_NAME,
            RNSentryVersion.REACT_NATIVE_SDK_PACKAGE_VERSION);
    @NotNull
    final SentryReplayOptions androidReplayOptions =
        new SentryReplayOptions(false, replaySdkVersion);

    if (!(rnOptions.hasKey("replaysSessionSampleRate")
        || rnOptions.hasKey("replaysOnErrorSampleRate"))) {
      return androidReplayOptions;
    }

    androidReplayOptions.setSessionSampleRate(
        rnOptions.hasKey("replaysSessionSampleRate")
            ? rnOptions.getDouble("replaysSessionSampleRate")
            : null);
    androidReplayOptions.setOnErrorSampleRate(
        rnOptions.hasKey("replaysOnErrorSampleRate")
            ? rnOptions.getDouble("replaysOnErrorSampleRate")
            : null);

    // Added before the early returns below, where text stays masked by the native default.
    androidReplayOptions.addMaskViewClass(PREPARED_LAYOUT_TEXT_VIEW_CLASS);

    if (!rnOptions.hasKey("mobileReplayOptions")) {
      return androidReplayOptions;
    }
    @Nullable final ReadableMap rnMobileReplayOptions = rnOptions.getMap("mobileReplayOptions");
    if (rnMobileReplayOptions == null) {
      return androidReplayOptions;
    }

    final boolean maskAllText =
        !rnMobileReplayOptions.hasKey("maskAllText")
            || rnMobileReplayOptions.getBoolean("maskAllText");
    androidReplayOptions.setMaskAllText(maskAllText);
    if (!maskAllText) {
      androidReplayOptions.addUnmaskViewClass(PREPARED_LAYOUT_TEXT_VIEW_CLASS);
    }
    androidReplayOptions.setMaskAllImages(
        !rnMobileReplayOptions.hasKey("maskAllImages")
            || rnMobileReplayOptions.getBoolean("maskAllImages"));

    final boolean redactVectors =
        !rnMobileReplayOptions.hasKey("maskAllVectors")
            || rnMobileReplayOptions.getBoolean("maskAllVectors");
    if (redactVectors) {
      androidReplayOptions.addMaskViewClass("com.horcrux.svg.SvgView"); // react-native-svg
    }

    if (rnMobileReplayOptions.hasKey("maskedViewClasses")) {
      @Nullable
      final ReadableArray maskedClasses = rnMobileReplayOptions.getArray("maskedViewClasses");
      if (maskedClasses != null) {
        for (int i = 0; i < maskedClasses.size(); i++) {
          androidReplayOptions.addMaskViewClass(maskedClasses.getString(i));
        }
      }
    }
    if (rnMobileReplayOptions.hasKey("unmaskedViewClasses")) {
      @Nullable
      final ReadableArray unmaskedClasses = rnMobileReplayOptions.getArray("unmaskedViewClasses");
      if (unmaskedClasses != null) {
        for (int i = 0; i < unmaskedClasses.size(); i++) {
          androidReplayOptions.addUnmaskViewClass(unmaskedClasses.getString(i));
        }
      }
    }

    if (rnMobileReplayOptions.hasKey("captureSurfaceViews")) {
      androidReplayOptions.setCaptureSurfaceViews(
          rnMobileReplayOptions.getBoolean("captureSurfaceViews"));
    }

    if (rnMobileReplayOptions.hasKey("screenshotStrategy")) {
      final String strategy = rnMobileReplayOptions.getString("screenshotStrategy");
      if ("canvas".equals(strategy)) {
        androidReplayOptions.setScreenshotStrategy(ScreenshotStrategyType.CANVAS);
      } else {
        androidReplayOptions.setScreenshotStrategy(ScreenshotStrategyType.PIXEL_COPY);
      }
    }

    // Forward network detail options so the native SDK emits the rrweb options event
    // that tells the frontend to render captured request/response details. Network
    // detail capture itself happens in the JS layer for React Native.
    if (rnMobileReplayOptions.hasKey("networkDetailAllowUrls")) {
      androidReplayOptions.setNetworkDetailAllowUrls(
          toStringList(rnMobileReplayOptions.getArray("networkDetailAllowUrls")));
    }
    if (rnMobileReplayOptions.hasKey("networkDetailDenyUrls")) {
      androidReplayOptions.setNetworkDetailDenyUrls(
          toStringList(rnMobileReplayOptions.getArray("networkDetailDenyUrls")));
    }
    if (rnMobileReplayOptions.hasKey("networkCaptureBodies")) {
      androidReplayOptions.setNetworkCaptureBodies(
          rnMobileReplayOptions.getBoolean("networkCaptureBodies"));
    }
    if (rnMobileReplayOptions.hasKey("networkRequestHeaders")) {
      androidReplayOptions.setNetworkRequestHeaders(
          toStringList(rnMobileReplayOptions.getArray("networkRequestHeaders")));
    }
    if (rnMobileReplayOptions.hasKey("networkResponseHeaders")) {
      androidReplayOptions.setNetworkResponseHeaders(
          toStringList(rnMobileReplayOptions.getArray("networkResponseHeaders")));
    }

    androidReplayOptions.setMaskViewContainerClass(RNSentryReplayMask.class.getName());
    androidReplayOptions.setUnmaskViewContainerClass(RNSentryReplayUnmask.class.getName());

    return androidReplayOptions;
  }

  private static List<String> toStringList(@Nullable ReadableArray array) {
    final List<String> result = new ArrayList<>();
    if (array == null) {
      return result;
    }
    for (int i = 0; i < array.size(); i++) {
      if (array.getType(i) == ReadableType.String) {
        final String value = array.getString(i);
        if (value != null) {
          result.add(value);
        }
      }
    }
    return result;
  }

  private static void setEventOriginTag(SentryEvent event) {
    // We hardcode native-java as only java events are processed by the Android SDK.
    SdkVersion sdk = event.getSdk();
    if (sdk != null) {
      switch (sdk.getName()) {
        case RNSentryVersion.NATIVE_SDK_NAME:
          setEventEnvironmentTag(event, "native");
          break;
        case RNSentryVersion.ANDROID_SDK_NAME:
          setEventEnvironmentTag(event, "java");
          break;
        default:
          break;
      }
    }
  }

  private static void setEventEnvironmentTag(SentryEvent event, String environment) {
    event.setTag("event.origin", "android");
    event.setTag("event.environment", environment);
  }

  private static @Nullable String getURLFromDSN(@Nullable String dsn) {
    if (dsn == null) {
      return null;
    }
    URI uri = null;
    try {
      uri = new URI(dsn);
    } catch (URISyntaxException e) {
      return null;
    }
    return uri.getScheme() + "://" + uri.getHost();
  }
}
