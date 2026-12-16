package io.sentry.react;

import static io.sentry.android.core.internal.util.ScreenshotUtils.takeMaskedScreenshot;
import static io.sentry.vendor.Base64.NO_PADDING;
import static io.sentry.vendor.Base64.NO_WRAP;
import static java.util.concurrent.TimeUnit.SECONDS;

import android.app.Activity;
import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.res.AssetManager;
import android.net.Uri;
import android.os.Debug;
import android.os.Process;
import android.util.SparseIntArray;
import androidx.annotation.VisibleForTesting;
import androidx.core.app.FrameMetricsAggregator;
import androidx.fragment.app.FragmentActivity;
import androidx.fragment.app.FragmentManager;
import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReadableArray;
import com.facebook.react.bridge.ReadableMap;
import com.facebook.react.bridge.ReadableMapKeySetIterator;
import com.facebook.react.bridge.ReadableType;
import com.facebook.react.bridge.UiThreadUtil;
import com.facebook.react.bridge.WritableArray;
import com.facebook.react.bridge.WritableMap;
import com.facebook.react.bridge.WritableNativeArray;
import com.facebook.react.bridge.WritableNativeMap;
import io.sentry.Hint;
import io.sentry.ILogger;
import io.sentry.IScope;
import io.sentry.IScopes;
import io.sentry.ISentryExecutorService;
import io.sentry.ISerializer;
import io.sentry.PerformanceCollectionData;
import io.sentry.PropagationContext;
import io.sentry.ScopesAdapter;
import io.sentry.Sentry;
import io.sentry.SentryAttributes;
import io.sentry.SentryDate;
import io.sentry.SentryDateProvider;
import io.sentry.SentryEnvelope;
import io.sentry.SentryEnvelopeItem;
import io.sentry.SentryExecutorService;
import io.sentry.SentryLevel;
import io.sentry.SentryOptions;
import io.sentry.Session;
import io.sentry.android.core.AndroidProfiler;
import io.sentry.android.core.AppState;
import io.sentry.android.core.BuildInfoProvider;
import io.sentry.android.core.InternalSentrySdk;
import io.sentry.android.core.SentryAndroidDateProvider;
import io.sentry.android.core.SentryAndroidOptions;
import io.sentry.android.core.SentryFramesDelayResult;
import io.sentry.android.core.SentryShakeDetector;
import io.sentry.android.core.ViewHierarchyEventProcessor;
import io.sentry.android.core.internal.debugmeta.AssetsDebugMetaLoader;
import io.sentry.android.core.internal.util.SentryFrameMetricsCollector;
import io.sentry.android.core.performance.AppStartMetrics;
import io.sentry.cache.EnvelopeCache;
import io.sentry.cache.IEnvelopeCache;
import io.sentry.profilemeasurements.ProfileMeasurement;
import io.sentry.profilemeasurements.ProfileMeasurementValue;
import io.sentry.protocol.SdkVersion;
import io.sentry.protocol.SentryId;
import io.sentry.protocol.User;
import io.sentry.protocol.ViewHierarchy;
import io.sentry.transport.NoOpEnvelopeCache;
import io.sentry.util.DebugMetaPropertiesApplier;
import io.sentry.util.FileUtils;
import io.sentry.util.JsonSerializationUtils;
import io.sentry.util.LoadClass;
import io.sentry.util.MapObjectReader;
import io.sentry.vendor.Base64;
import java.io.BufferedInputStream;
import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.FileReader;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.URISyntaxException;
import java.nio.charset.Charset;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Properties;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Pattern;
import org.jetbrains.annotations.NotNull;
import org.jetbrains.annotations.Nullable;
import org.jetbrains.annotations.TestOnly;

public class RNSentryModuleImpl {

  public static final String NAME = "RNSentry";

  private static final RNSentryLogger rnLogger = new RNSentryLogger();
  private static final ILogger logger = rnLogger;
  private static final BuildInfoProvider buildInfo = new BuildInfoProvider(logger);
  private static final String modulesPath = "modules.json";
  private static final Charset UTF_8 = Charset.forName("UTF-8"); // NOPMD - Allow using UTF-8

  private final ReactApplicationContext reactApplicationContext;
  private final PackageInfo packageInfo;
  private FrameMetricsAggregator frameMetricsAggregator = null;
  @VisibleForTesting @Nullable SentryFrameMetricsCollector frameMetricsCollector = null;
  private @Nullable String frameMetricsListenerId = null;
  private boolean androidXAvailable;

  @VisibleForTesting static long lastStartTimestampMs = -1;

  // 700ms to constitute frozen frames.
  private static final int FROZEN_FRAME_THRESHOLD = 700;
  // 16ms (slower than 60fps) to constitute slow frames.
  private static final int SLOW_FRAME_THRESHOLD = 16;

  private static final int SCREENSHOT_TIMEOUT_SECONDS = 2;

  /**
   * Profiling traces rate. 101 hz means 101 traces in 1 second. Defaults to 101 to avoid possible
   * lockstep sampling. More on
   * https://stackoverflow.com/questions/45470758/what-is-lockstep-sampling
   */
  private int profilingTracesHz = 101;

  // Atomic because invalidate() (NativeModules/teardown thread) can null the reference
  // concurrently with stopProfiling() (JS thread). getAndSet gives us an atomic snapshot-and-clear.
  private final AtomicReference<AndroidProfiler> androidProfiler = new AtomicReference<>();

  // Atomic so that invalidate() can claim cleanup responsibility via compareAndSet/getAndSet.
  // startProfiling/stopProfiling run on the JS thread (@ReactMethod isBlockingSynchronousMethod);
  // invalidate runs on the NativeModules/teardown thread. Without atomicity, invalidate could
  // observe a stale false and skip disabling a running Hermes sampler.
  private final AtomicBoolean isProfiling = new AtomicBoolean(false);

  // Id of the composite performance collection (CPU/memory) running alongside the Android
  // profiler. Collections started by id never time out, so every exit path must stop it.
  private final AtomicReference<String> performanceCollectionId = new AtomicReference<>();

  private boolean isProguardDebugMetaLoaded = false;
  private @Nullable String proguardUuid = null;
  private String cacheDirPath = null;
  private ISentryExecutorService executorService = null;

  private final @NotNull Runnable emitNewFrameEvent;

  private final @NotNull RNSentryJSHangTracker jsHangTracker;

  private static final String ON_SHAKE_EVENT = "rn_sentry_on_shake";
  private @Nullable SentryShakeDetector shakeDetector;

  /** Max trace file size in bytes. */
  private long maxTraceFileSize = 5 * 1024 * 1024;

  private final @NotNull SentryDateProvider dateProvider;
  private final @NotNull LoadClass loadClass;

  // Set when the React instance is destroyed. A profile must not start after the cleanup, or the
  // Hermes sampler stays on while the JS thread exits.
  private final AtomicBoolean isDestroyed = new AtomicBoolean(false);

  private final @Nullable RNSentryBeforeDestroyListener beforeDestroyListener;

  public RNSentryModuleImpl(ReactApplicationContext reactApplicationContext) {
    packageInfo = getPackageInfo(reactApplicationContext);
    this.reactApplicationContext = reactApplicationContext;
    this.emitNewFrameEvent = createEmitNewFrameEvent();
    this.dateProvider = new SentryAndroidDateProvider();
    this.loadClass = new LoadClass();
    this.jsHangTracker = createJsHangTracker(reactApplicationContext);
    this.beforeDestroyListener =
        RNSentryBeforeDestroyListener.register(reactApplicationContext, this::invalidate, logger);
  }

  private static @NotNull RNSentryJSHangTracker createJsHangTracker(
      final @NotNull ReactApplicationContext reactContext) {
    return new RNSentryJSHangTracker(
        // runOnJSQueueThread returns void on older React Native versions, so the result is not
        // used.
        runnable -> {
          reactContext.runOnJSQueueThread(runnable);
          return true;
        },
        durationMs -> RNSentryHermesSampler.sample(durationMs, reactContext.getCacheDir()),
        // The capture can wait for disk I/O, so it must not keep the tracker thread from ending.
        event -> {
          final Thread capture =
              new Thread(() -> Sentry.captureEvent(event), "io.sentry.react.js-hang-capture");
          capture.setDaemon(true);
          capture.start();
        },
        () ->
            Boolean.TRUE.equals(AppState.getInstance().isInBackground())
                || Debug.isDebuggerConnected(),
        logger);
  }

  private ReactApplicationContext getReactApplicationContext() {
    return this.reactApplicationContext;
  }

  private @Nullable Activity getCurrentActivity() {
    return this.reactApplicationContext.getCurrentActivity();
  }

  private @NotNull Runnable createEmitNewFrameEvent() {
    return () -> {
      final SentryDate endDate = dateProvider.now();
      RNSentryTimeToDisplay.putTimeToInitialDisplayForActiveSpan(endDate.nanoTimestamp() / 1e9);
    };
  }

  private void initFragmentInitialFrameTracking() {
    final RNSentryReactFragmentLifecycleTracer fragmentLifecycleTracer =
        new RNSentryReactFragmentLifecycleTracer(buildInfo, emitNewFrameEvent, logger);

    final @Nullable Activity currentActivity = getCurrentActivity();
    if (currentActivity instanceof FragmentActivity) {
      final @Nullable FragmentManager supportFragmentManager =
          ((FragmentActivity) currentActivity).getSupportFragmentManager();
      if (supportFragmentManager != null) {
        supportFragmentManager.registerFragmentLifecycleCallbacks(fragmentLifecycleTracer, true);
      }
    }
  }

  public void initNativeReactNavigationNewFrameTracking(Promise promise) {
    this.initFragmentInitialFrameTracking();
    promise.resolve(null);
  }

  public void initNativeSdk(final ReadableMap rnOptions, Promise promise) {
    // Set the React context for the logger so it can forward logs to JS
    rnLogger.setReactContext(this.reactApplicationContext);

    try {
      RNSentryStart.startWithOptions(
          getApplicationContext(),
          rnOptions,
          getCurrentActivity(),
          options -> {
            // The JS options don't carry the configuration of the native init, apply it again
            RNSentrySDK.applyNativeConfiguration(options);
            // Use our custom logger that forwards to JS
            options.setLogger(rnLogger);
          },
          logger);
    } catch (Throwable e) { // NOPMD - mirror iOS reject-on-failure behavior
      logger.log(SentryLevel.ERROR, "Failed to initialize Sentry Android SDK", e);
      promise.reject("SentryReactNative", e.getMessage(), e);
      return;
    }

    // Toggle the TurboModule perf-logger sink based on the JS option. The
    // sink lazy-installs the native `NativeModulePerfLogger` on first enable;
    // we therefore want this to run only after the native SDK has started
    // successfully — otherwise we'd claim React Native's perf-logger slot
    // while no Sentry SDK is around to consume the data.
    //
    // Always reconcile to a concrete boolean (defaulting to `false`) so a
    // re-init that omits the key cannot leave a previous opt-in latched on:
    // the native controller is process-wide and not reset by closeNativeSdk.
    // The explicit `ReadableType.Boolean` check guards against JS passing a
    // non-boolean (number, string, null), which would crash `getBoolean`
    // with `UnexpectedNativeTypeException`.
    final boolean enableTurboModuleTracking =
        rnOptions.hasKey("enableTurboModuleTracking")
            && rnOptions.getType("enableTurboModuleTracking") == ReadableType.Boolean
            && rnOptions.getBoolean("enableTurboModuleTracking");
    // Defensive: the tracker only catches `UnsatisfiedLinkError` itself, but
    // `System.loadLibrary` can also raise `SecurityException` and the native
    // method could throw arbitrary `RuntimeException`. An uncaught exception
    // here would skip `promise.resolve(true)` and leave the JS-side
    // `initNativeSdk` promise pending forever. The SDK has already started
    // successfully by this point, so treat any tracking-toggle failure as
    // non-fatal and just log it.
    try {
      RNSentryTurboModulePerfTracker.setEnabled(enableTurboModuleTracking);
    } catch (Throwable t) { // NOPMD - tracking is best-effort, must not break init
      logger.log(
          SentryLevel.WARNING, "Failed to toggle TurboModule perf tracking: " + t.getMessage());
    }

    promise.resolve(true);
  }

  @TestOnly
  protected Context getApplicationContext() {
    final Context context = this.getReactApplicationContext().getApplicationContext();
    if (context == null) {
      logger.log(
          SentryLevel.ERROR, "ApplicationContext is null, using ReactApplicationContext fallback.");
      return this.getReactApplicationContext();
    }
    return context;
  }

  public void crash() {
    throw new RuntimeException("TEST - Sentry Client Crash (only works in release mode)");
  }

  public void addListener(String eventType) {
    // Is must be defined otherwise the generated interface from TS won't be
    // fulfilled
    logger.log(SentryLevel.ERROR, "addListener of NativeEventEmitter can't be used on Android!");
  }

  public void removeListeners(double id) {
    // removeListeners does not carry event-type information, so it cannot be used
    // to track shake listeners selectively. Shake detection is managed exclusively
    // via enableShakeDetection / disableShakeDetection.
  }

  private void startShakeDetection() {
    if (shakeDetector != null) {
      return;
    }

    try { // NOPMD - We don't want to crash in any case
      final ReactApplicationContext context = getReactApplicationContext();
      shakeDetector = new SentryShakeDetector(logger);
      shakeDetector.start(
          context,
          () -> {
            try { // NOPMD - We don't want to crash in any case
              final ReactApplicationContext ctx = getReactApplicationContext();
              if (ctx.hasActiveReactInstance()) {
                ctx.getJSModule(
                        com.facebook.react.modules.core.DeviceEventManagerModule
                            .RCTDeviceEventEmitter.class)
                    .emit(ON_SHAKE_EVENT, null);
              }
            } catch (Throwable e) { // NOPMD - We don't want to crash in any case
              logger.log(SentryLevel.WARNING, "Failed to emit shake event.", e);
            }
          });
    } catch (Throwable e) { // NOPMD - We don't want to crash in any case
      logger.log(SentryLevel.WARNING, "Failed to start shake detection.", e);
      shakeDetector = null;
    }
  }

  private void stopShakeDetection() {
    try { // NOPMD - We don't want to crash in any case
      if (shakeDetector != null) {
        shakeDetector.stop();
        shakeDetector = null;
      }
    } catch (Throwable e) { // NOPMD - We don't want to crash in any case
      logger.log(SentryLevel.WARNING, "Failed to stop shake detection.", e);
      shakeDetector = null;
    }
  }

  public void enableShakeDetection() {
    startShakeDetection();
  }

  public void disableShakeDetection() {
    stopShakeDetection();
  }

  public void pauseAppHangTracking() {
    // No-op: App hang tracking is iOS-only
  }

  public void resumeAppHangTracking() {
    // No-op: App hang tracking is iOS-only
  }

  public void startJsHangTracking(double timeoutIntervalMs, @Nullable String bundleDebugId) {
    // The cast below needs a finite value, and values below 1 ms would become 0.
    if (Double.isNaN(timeoutIntervalMs)
        || Double.isInfinite(timeoutIntervalMs)
        || timeoutIntervalMs < 1) {
      logger.log(
          SentryLevel.WARNING,
          "Not starting JS hang tracking, invalid timeoutIntervalMs: " + timeoutIntervalMs);
      return;
    }
    // The tracker must not start after the cleanup, or its sampler can be on while the JS thread
    // exits.
    if (isDestroyed.get()) {
      return;
    }
    try {
      jsHangTracker.start((long) timeoutIntervalMs, bundleDebugId);
      // invalidate() can run between the check above and start(), and then it stopped nothing.
      if (isDestroyed.get()) {
        jsHangTracker.stop();
      }
    } catch (Throwable e) { // NOPMD - We don't want to crash in any case
      logger.log(SentryLevel.WARNING, "Failed to start JS hang tracking.", e);
    }
  }

  public void stopJsHangTracking() {
    jsHangTracker.stop();
  }

  public void setAttachJsHangFlamegraph(boolean enabled) {
    // No-op: the JS hang flame graph is iOS-only
  }

  public void fetchModules(Promise promise) {
    final AssetManager assets = this.getReactApplicationContext().getResources().getAssets();
    try (InputStream stream = new BufferedInputStream(assets.open(modulesPath))) {
      int size = stream.available();
      byte[] buffer = new byte[size];
      stream.read(buffer);
      stream.close();
      String modulesJson = new String(buffer, UTF_8);
      promise.resolve(modulesJson);
    } catch (FileNotFoundException e) {
      promise.resolve(null);
    } catch (Throwable e) { // NOPMD - We don't want to crash in any case
      logger.log(SentryLevel.WARNING, "Fetching JS Modules failed.");
      promise.resolve(null);
    }
  }

  public void fetchNativeRelease(Promise promise) {
    WritableMap release = Arguments.createMap();
    release.putString("id", packageInfo.packageName);
    release.putString("version", packageInfo.versionName);
    release.putString("build", String.valueOf(packageInfo.versionCode));
    promise.resolve(release);
  }

  public void fetchNativeAppStart(Promise promise) {
    fetchNativeAppStart(
        promise, AppStartMetrics.getInstance(), InternalSentrySdk.getAppStartMeasurement(), logger);
  }

  protected void fetchNativeAppStart(
      Promise promise,
      final AppStartMetrics metrics,
      final Map<String, Object> metricsDataBag,
      ILogger logger) {
    if (!metrics.isAppLaunchedInForeground()) {
      logger.log(SentryLevel.WARNING, "Invalid app start data: app not launched in foreground.");
      promise.resolve(null);
      return;
    }

    WritableMap mutableMeasurement =
        (WritableMap) RNSentryMapConverter.convertToWritable(metricsDataBag);

    long currentStartTimestampMs = metrics.getAppStartTimeSpan().getStartTimestampMs();
    boolean hasFetched =
        lastStartTimestampMs > 0 && lastStartTimestampMs == currentStartTimestampMs;
    mutableMeasurement.putBoolean("has_fetched", hasFetched);

    if (lastStartTimestampMs < 0) {
      logger.log(SentryLevel.DEBUG, "App Start data reported to the RN layer for the first time.");
    } else if (hasFetched) {
      logger.log(SentryLevel.DEBUG, "App Start data already fetched from native before.");
    } else {
      logger.log(SentryLevel.DEBUG, "App Start data updated, reporting to the RN layer again.");
    }

    // When activity is destroyed but the application process is kept alive
    // the next activity creation is considered warm start.
    // The app start metrics will be updated by the the Android SDK.
    // To let the RN JS layer know these are new start data we compare the start
    // timestamps.
    lastStartTimestampMs = currentStartTimestampMs;

    // Clears start metrics, making them ready for recording warm app start
    metrics.onAppStartSpansSent();

    promise.resolve(mutableMeasurement);
  }

  /** Returns frames metrics at the current point in time. */
  public void fetchNativeFrames(Promise promise) {
    if (!isFrameMetricsAggregatorAvailable()) {
      promise.resolve(null);
    } else {
      try {
        int totalFrames = 0;
        int slowFrames = 0;
        int frozenFrames = 0;

        final SparseIntArray[] framesRates = frameMetricsAggregator.getMetrics();

        if (framesRates != null) {
          final SparseIntArray totalIndexArray = framesRates[FrameMetricsAggregator.TOTAL_INDEX];
          if (totalIndexArray != null) {
            for (int i = 0; i < totalIndexArray.size(); i++) {
              int frameTime = totalIndexArray.keyAt(i);
              int numFrames = totalIndexArray.valueAt(i);
              totalFrames += numFrames;
              // hard coded values, its also in the official android docs and frame metrics
              // API
              if (frameTime > FROZEN_FRAME_THRESHOLD) {
                // frozen frames, threshold is 700ms
                frozenFrames += numFrames;
              } else if (frameTime > SLOW_FRAME_THRESHOLD) {
                // slow frames, above 16ms, 60 frames/second
                slowFrames += numFrames;
              }
            }
          }
        }

        WritableMap map = Arguments.createMap();
        map.putInt("totalFrames", totalFrames);
        map.putInt("slowFrames", slowFrames);
        map.putInt("frozenFrames", frozenFrames);

        promise.resolve(map);
      } catch (Throwable ignored) { // NOPMD - We don't want to crash in any case
        logger.log(SentryLevel.WARNING, "Error fetching native frames.");
        promise.resolve(null);
      }
    }
  }

  public void fetchNativeFramesDelay(
      double startTimestampSeconds, double endTimestampSeconds, Promise promise) {
    try {
      // Convert wall-clock seconds to System.nanoTime() based nanos
      long nowNanos = System.nanoTime();
      double nowSeconds = System.currentTimeMillis() / 1e3;

      double startOffsetSeconds = nowSeconds - startTimestampSeconds;
      double endOffsetSeconds = nowSeconds - endTimestampSeconds;

      if (startOffsetSeconds < 0
          || endOffsetSeconds < 0
          || (long) (startOffsetSeconds * 1e9) > nowNanos
          || (long) (endOffsetSeconds * 1e9) > nowNanos) {
        promise.resolve(null);
        return;
      }

      long startNanos = nowNanos - (long) (startOffsetSeconds * 1e9);
      long endNanos = nowNanos - (long) (endOffsetSeconds * 1e9);

      if (frameMetricsCollector == null) {
        promise.resolve(null);
        return;
      }

      SentryFramesDelayResult result = frameMetricsCollector.getFramesDelay(startNanos, endNanos);
      if (result != null && result.getDelaySeconds() >= 0) {
        promise.resolve(result.getDelaySeconds());
      } else {
        promise.resolve(null);
      }
    } catch (Throwable ignored) { // NOPMD - We don't want to crash in any case
      logger.log(SentryLevel.WARNING, "Error fetching native frames delay.");
      promise.resolve(null);
    }
  }

  public void captureReplay(boolean isHardCrash, Promise promise) {
    Sentry.getCurrentScopes().getOptions().getReplayController().captureReplay(isHardCrash);
    // Resolve with the scope's replayId, which is populated only when a replay
    // was actually sent. Returning the controller's buffered id here would make
    // JS treat an on-error sampling miss as a successful flush, diverging from
    // iOS (which resolves nil unless a replay was captured).
    promise.resolve(getReplayIdFromScope());
  }

  public void startReplay(Promise promise) {
    try {
      Sentry.replay().start();
      promise.resolve(null);
    } catch (Throwable e) { // NOPMD - degrade at the bridge boundary, never crash the host app
      logger.log(SentryLevel.ERROR, "Failed to start replay", e);
      promise.reject("SentryReactNative", e.getMessage(), e);
    }
  }

  public void startReplayBuffering(Promise promise) {
    try {
      Sentry.replay().startBuffering();
      promise.resolve(null);
    } catch (Throwable e) { // NOPMD - degrade at the bridge boundary, never crash the host app
      logger.log(SentryLevel.ERROR, "Failed to start replay buffering", e);
      promise.reject("SentryReactNative", e.getMessage(), e);
    }
  }

  public void stopReplay(Promise promise) {
    try {
      Sentry.replay().stop();
      promise.resolve(null);
    } catch (Throwable e) { // NOPMD - degrade at the bridge boundary, never crash the host app
      logger.log(SentryLevel.ERROR, "Failed to stop replay", e);
      promise.reject("SentryReactNative", e.getMessage(), e);
    }
  }

  public void pauseReplay(Promise promise) {
    try {
      Sentry.replay().pause();
      promise.resolve(null);
    } catch (Throwable e) { // NOPMD - degrade at the bridge boundary, never crash the host app
      logger.log(SentryLevel.ERROR, "Failed to pause replay", e);
      promise.reject("SentryReactNative", e.getMessage(), e);
    }
  }

  public void resumeReplay(Promise promise) {
    try {
      Sentry.replay().resume();
      promise.resolve(null);
    } catch (Throwable e) { // NOPMD - degrade at the bridge boundary, never crash the host app
      logger.log(SentryLevel.ERROR, "Failed to resume replay", e);
      promise.reject("SentryReactNative", e.getMessage(), e);
    }
  }

  public void pauseReplayTouchTracking(Promise promise) {
    try {
      Sentry.replay().pauseTouchTracking();
      promise.resolve(null);
    } catch (Throwable e) { // NOPMD - degrade at the bridge boundary, never crash the host app
      logger.log(SentryLevel.ERROR, "Failed to pause replay touch tracking", e);
      promise.reject("SentryReactNative", e.getMessage(), e);
    }
  }

  public void resumeReplayTouchTracking(Promise promise) {
    try {
      Sentry.replay().resumeTouchTracking();
      promise.resolve(null);
    } catch (Throwable e) { // NOPMD - degrade at the bridge boundary, never crash the host app
      logger.log(SentryLevel.ERROR, "Failed to resume replay touch tracking", e);
      promise.reject("SentryReactNative", e.getMessage(), e);
    }
  }

  public void flushReplay(Promise promise) {
    try {
      Sentry.replay().flush();
      promise.resolve(null);
    } catch (Throwable e) { // NOPMD - degrade at the bridge boundary, never crash the host app
      logger.log(SentryLevel.ERROR, "Failed to flush replay", e);
      promise.reject("SentryReactNative", e.getMessage(), e);
    }
  }

  public void startProfiler(Promise promise) {
    try {
      Sentry.startProfiler();
      final SentryId profilerId =
          Sentry.getCurrentScopes().getOptions().getContinuousProfiler().getProfilerId();
      promise.resolve(SentryId.EMPTY_ID.equals(profilerId) ? null : profilerId.toString());
    } catch (Throwable e) { // NOPMD - degrade at the bridge boundary, never crash the host app
      logger.log(SentryLevel.ERROR, "Failed to start the profiler", e);
      promise.reject("SentryReactNative", e.getMessage(), e);
    }
  }

  public String getCurrentThreadId() {
    return String.valueOf(Process.myTid());
  }

  public void stopProfiler(Promise promise) {
    try {
      Sentry.stopProfiler();
      promise.resolve(null);
    } catch (Throwable e) { // NOPMD - degrade at the bridge boundary, never crash the host app
      logger.log(SentryLevel.ERROR, "Failed to stop the profiler", e);
      promise.reject("SentryReactNative", e.getMessage(), e);
    }
  }

  public void registerReplayTraceId(String traceId) {
    // Forward a trace id seen on a sent event to Session Replay so it lands in
    // the current segment's `trace_ids`. The controller owns dedup, the
    // per-segment cap, and the no-op when no replay is recording.
    // `new SentryId(String)` normalizes the un-hyphenated 32-char hex from JS.
    try {
      Sentry.getCurrentScopes()
          .getOptions()
          .getReplayController()
          .registerTraceId(new SentryId(traceId));
    } catch (Throwable e) { // NOPMD - degrade at the bridge boundary, never crash the host app
      logger.log(SentryLevel.ERROR, "Failed to register replay trace id", e);
    }
  }

  public @Nullable String getCurrentReplayId() {
    // Prefer the replay controller's id: it is assigned when recording starts
    // (buffer or session) and is therefore available BEFORE a replay is
    // flushed, so a buffered (on-error) replay can be linked to the event in
    // `beforeSend`. The scope's replayId is only populated once a replay is
    // sent, so it stays empty while a buffer replay is recording (issue #6598).
    final @NotNull SentryId controllerId =
        Sentry.getCurrentScopes().getOptions().getReplayController().getReplayId();
    if (!SentryId.EMPTY_ID.equals(controllerId)) {
      return controllerId.toString();
    }

    return getReplayIdFromScope();
  }

  private @Nullable String getReplayIdFromScope() {
    final @Nullable IScope scope = InternalSentrySdk.getCurrentScope();
    if (scope == null) {
      return null;
    }

    final @NotNull SentryId id = scope.getReplayId();
    if (SentryId.EMPTY_ID.equals(id)) {
      return null;
    }
    return id.toString();
  }

  public void captureEnvelope(String rawBytes, ReadableMap options, Promise promise) {
    byte[] bytes = Base64.decode(rawBytes, Base64.DEFAULT);
    final boolean hardCrashed = options.hasKey("hardCrashed") && options.getBoolean("hardCrashed");

    try {
      if (!hardCrashed || isAppDebuggable() || !storeHardCrashEnvelope(bytes)) {
        InternalSentrySdk.captureEnvelope(bytes, !hardCrashed);
      }
    } catch (Throwable e) { // NOPMD - We don't want to crash in any case
      logger.log(SentryLevel.ERROR, "Error while capturing envelope");
      promise.resolve(false);
    }
    promise.resolve(true);
  }

  /** Mirrors the iOS {@code #if DEBUG} gate: debug builds keep the direct capture path. */
  private boolean isAppDebuggable() {
    final @Nullable ApplicationInfo appInfo = reactApplicationContext.getApplicationInfo();
    return appInfo != null && (appInfo.flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
  }

  /**
   * Writes a hard-crash envelope to the offline cache on the calling thread, like iOS {@code
   * store}. {@code InternalSentrySdk.captureEnvelope} only queues the envelope on the transport
   * executor; React Native then rethrows the error as {@code JavascriptException}, which is an
   * ignored exception type, so the process dies before the executor writes the envelope to disk.
   * The next launch sends the cached file. Returns false without touching anything when there is no
   * disk cache, so the caller falls back to the queued path.
   */
  private boolean storeHardCrashEnvelope(final @NotNull byte[] bytes) throws IOException {
    final @NotNull IScopes scopes = Sentry.getCurrentScopes();
    final @NotNull SentryOptions sentryOptions = scopes.getOptions();
    final @NotNull IEnvelopeCache cache = sentryOptions.getEnvelopeDiskCache();
    final @Nullable String cacheDirPath = sentryOptions.getCacheDirPath();
    if (!sentryOptions.isEnabled() || cacheDirPath == null || cache instanceof NoOpEnvelopeCache) {
      return false;
    }

    final @Nullable SentryEnvelope envelope;
    try (InputStream in = new ByteArrayInputStream(bytes)) {
      envelope = sentryOptions.getEnvelopeReader().read(in);
    } catch (IOException | IllegalArgumentException e) {
      logger.log(SentryLevel.ERROR, "Failed to read the hard crash envelope.", e);
      return false;
    }
    if (envelope == null) {
      return false;
    }

    final @NotNull List<SentryEnvelopeItem> items = new ArrayList<>();
    for (final SentryEnvelopeItem item : envelope.getItems()) {
      items.add(item);
    }

    // Same session handling as InternalSentrySdk.captureEnvelope for a crash: end the session as
    // crashed and remove it from the scope so it is not sent twice.
    final @NotNull AtomicReference<Session> crashedSession = new AtomicReference<>();
    scopes.configureScope(
        scope ->
            scope.withSession(
                session -> {
                  if (session != null && session.update(Session.State.Crashed, null, true, null)) {
                    session.end();
                    scope.clearSession();
                    crashedSession.set(session.clone());
                  }
                }));
    final @Nullable Session session = crashedSession.get();
    if (session != null) {
      items.add(SentryEnvelopeItem.fromSession(sentryOptions.getSerializer(), session));
    }

    final @NotNull SentryEnvelope repackaged = new SentryEnvelope(envelope.getHeader(), items);
    if (!cache.storeEnvelope(repackaged, new Hint())) {
      logger.log(SentryLevel.ERROR, "Failed to store the hard crash envelope, queueing it.");
      scopes.captureEnvelope(repackaged);
      return true;
    }

    // The crashed session is now on disk, so the persisted current-session file can go. If the
    // store failed, the file stays so the next launch still reports the session as abnormal.
    if (session != null && !EnvelopeCache.getCurrentSessionFile(cacheDirPath).delete()) {
      logger.log(SentryLevel.WARNING, "Failed to delete the current session file.");
    }
    return true;
  }

  public void captureScreenshot(Promise promise) {

    final Activity activity = getCurrentActivity();
    if (activity == null) {
      logger.log(SentryLevel.WARNING, "CurrentActivity is null, can't capture screenshot.");
      promise.resolve(null);
      return;
    }

    final byte[] raw = takeScreenshotOnUiThread(activity);

    if (raw == null || raw.length == 0) {
      logger.log(SentryLevel.WARNING, "Screenshot is null, screen was not captured.");
      promise.resolve(null);
      return;
    }

    final WritableNativeArray data = new WritableNativeArray();
    for (final byte b : raw) {
      data.pushInt(b);
    }
    final WritableMap screenshot = new WritableNativeMap();
    screenshot.putString("contentType", "image/png");
    screenshot.putArray("data", data);
    screenshot.putString("filename", "screenshot.png");

    final WritableArray screenshotsArray = new WritableNativeArray();
    screenshotsArray.pushMap(screenshot);
    promise.resolve(screenshotsArray);
  }

  private static byte[] takeScreenshotOnUiThread(Activity activity) {
    final SentryOptions options = Sentry.getCurrentScopes().getOptions();
    if (!(options instanceof SentryAndroidOptions)) {
      // Without the native options the masking configuration is unknown, so don't risk an
      // unmasked screenshot
      logger.log(SentryLevel.WARNING, "SentryAndroidOptions not available, can't take screenshot.");
      return new byte[0];
    }
    final SentryAndroidOptions androidOptions = (SentryAndroidOptions) options;

    CountDownLatch doneSignal = new CountDownLatch(1);
    final byte[][] bytesWrapper = {{}}; // wrapper to be able to set the value in the runnable
    final Runnable runTakeScreenshot =
        () -> {
          bytesWrapper[0] = takeMaskedScreenshot(activity, androidOptions, buildInfo);
          doneSignal.countDown();
        };

    if (UiThreadUtil.isOnUiThread()) {
      runTakeScreenshot.run();
    } else {
      UiThreadUtil.runOnUiThread(runTakeScreenshot);
    }

    try {
      doneSignal.await(SCREENSHOT_TIMEOUT_SECONDS, SECONDS);
    } catch (InterruptedException e) {
      logger.log(SentryLevel.ERROR, "Screenshot process was interrupted.");
      return new byte[0];
    }

    return bytesWrapper[0];
  }

  public void fetchViewHierarchy(Promise promise) {
    final @Nullable Activity activity = getCurrentActivity();
    final @Nullable ViewHierarchy viewHierarchy =
        ViewHierarchyEventProcessor.snapshotViewHierarchy(activity, logger);
    if (viewHierarchy == null) {
      logger.log(SentryLevel.ERROR, "Could not get ViewHierarchy.");
      promise.resolve(null);
      return;
    }

    ISerializer serializer = ScopesAdapter.getInstance().getOptions().getSerializer();
    final @Nullable byte[] bytes =
        JsonSerializationUtils.bytesFrom(serializer, logger, viewHierarchy);
    if (bytes == null) {
      logger.log(SentryLevel.ERROR, "Could not serialize ViewHierarchy.");
      promise.resolve(null);
      return;
    }
    if (bytes.length < 1) {
      logger.log(SentryLevel.ERROR, "Got empty bytes array after serializing ViewHierarchy.");
      promise.resolve(null);
      return;
    }

    final WritableNativeArray data = new WritableNativeArray();
    for (final byte b : bytes) {
      data.pushInt(b);
    }
    promise.resolve(data);
  }

  private static PackageInfo getPackageInfo(Context ctx) {
    try {
      return ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
    } catch (PackageManager.NameNotFoundException e) {
      logger.log(SentryLevel.WARNING, "Error getting package info.");
      return null;
    }
  }

  public void setUser(final ReadableMap userKeys, final ReadableMap userDataKeys) {
    Sentry.configureScope(
        scope -> {
          if (userKeys == null && userDataKeys == null) {
            scope.setUser(null);
          } else {
            try {
              final MapObjectReader reader =
                  new MapObjectReader(
                      userKeys != null
                          ? RNSentryBreadcrumb.toDeepHashMap(userKeys)
                          : new HashMap<>());
              final User userInstance = new User.Deserializer().deserialize(reader, logger);

              if (userDataKeys != null) {
                Map<String, String> userDataMap = new HashMap<>();
                ReadableMapKeySetIterator it = userDataKeys.keySetIterator();
                while (it.hasNextKey()) {
                  String key = it.nextKey();
                  String value = userDataKeys.getString(key);

                  // other is ConcurrentHashMap and can't have null values
                  if (value != null) {
                    userDataMap.put(key, value);
                  }
                }

                userInstance.setData(userDataMap);
              }

              scope.setUser(userInstance);
            } catch (Exception e) {
              logger.log(SentryLevel.ERROR, "Failed to deserialize user from map.", e);
              scope.setUser(null);
            }
          }
        });
  }

  public void addBreadcrumb(final ReadableMap breadcrumb) {
    Sentry.configureScope(
        scope -> {
          scope.addBreadcrumb(RNSentryBreadcrumb.fromMap(breadcrumb, logger));

          final @Nullable String screen = RNSentryBreadcrumb.getCurrentScreenFrom(breadcrumb);
          if (screen != null) {
            scope.setScreen(screen);
          }
        });
  }

  public void clearBreadcrumbs() {
    Sentry.configureScope(
        scope -> {
          scope.clearBreadcrumbs();
        });
  }

  public void popTimeToDisplayFor(String screenId, Promise promise) {
    if (screenId != null) {
      promise.resolve(RNSentryTimeToDisplay.popTimeToDisplayFor(screenId));
    } else {
      promise.resolve(null);
    }
  }

  public boolean setActiveSpanId(@Nullable String spanId) {
    RNSentryTimeToDisplay.setActiveSpanId(spanId);
    return true; // The return ensure RN executes the code synchronously
  }

  public boolean setCurrentScopePropagationContext(@Nullable ReadableMap ctx) {
    if (ctx == null || !ctx.hasKey("traceId") || !ctx.hasKey("spanId")) {
      return false;
    }
    String traceId = ctx.getString("traceId");
    String spanId = ctx.getString("spanId");
    if (traceId == null || spanId == null) {
      return false;
    }
    Double sampleRand = ctx.hasKey("sampleRand") ? ctx.getDouble("sampleRand") : null;
    Boolean sampled = ctx.hasKey("sampled") ? ctx.getBoolean("sampled") : null;

    PropagationContext propagationContext =
        PropagationContext.fromExistingTrace(traceId, spanId, null, sampleRand);
    propagationContext.setSampled(sampled);
    Sentry.configureScope(scope -> scope.setPropagationContext(propagationContext));
    return true; // The return ensures RN executes the method synchronously
  }

  public void setExtra(String key, String extra) {
    if (key == null || extra == null) {
      logger.log(
          SentryLevel.ERROR,
          "RNSentry.setExtra called with null key or value, can't change extra.");
      return;
    }

    Sentry.configureScope(
        scope -> {
          scope.setExtra(key, extra);
        });
  }

  public void setContext(final String key, final ReadableMap context) {
    if (key == null) {
      logger.log(
          SentryLevel.ERROR, "RNSentry.setContext called with null key, can't change context.");
      return;
    }

    Sentry.configureScope(
        scope -> {
          if (context == null) {
            scope.removeContexts(key);
            return;
          }

          final Map<String, Object> contextHashMap = context.toHashMap();
          scope.setContexts(key, contextHashMap);
        });
  }

  public void removeContext(final String key) {
    if (key == null) {
      logger.log(
          SentryLevel.ERROR, "RNSentry.removeContext called with null key, can't remove context.");
      return;
    }

    Sentry.configureScope(
        scope -> {
          scope.removeContexts(key);
        });
  }

  public void setTag(String key, String value) {
    Sentry.configureScope(scope -> setTagOnScope(scope, key, value));
  }

  // Empty values are rejected by ingestion, so treat them as a removal.
  static void setTagOnScope(
      final @NotNull IScope scope, final @NotNull String key, final @Nullable String value) {
    if (value == null || value.isEmpty()) {
      scope.removeTag(key);
      return;
    }
    scope.setTag(key, value);
  }

  public void addFeatureFlag(String name, boolean value) {
    Sentry.addFeatureFlag(name, value);
  }

  public void clearFeatureFlags() {
    Sentry.configureScope(IScope::clearFeatureFlags);
  }

  public void setAttribute(String key, String value) {
    Sentry.configureScope(
        scope -> {
          scope.setAttribute(key, value);
        });
  }

  public void setAttributes(ReadableMap attributes) {
    Sentry.configureScope(
        scope -> {
          final Map<String, Object> attributesHashMap = attributes.toHashMap();
          scope.setAttributes(SentryAttributes.fromMap(attributesHashMap));
        });
  }

  public void removeAttribute(String key) {
    Sentry.configureScope(
        scope -> {
          scope.removeAttribute(key);
        });
  }

  public void closeNativeSdk(Promise promise) {
    Sentry.close();

    disableNativeFramesTracking();

    promise.resolve(true);
  }

  public void enableNativeFramesTracking() {
    androidXAvailable = checkAndroidXAvailability();

    if (androidXAvailable) {
      frameMetricsAggregator = new FrameMetricsAggregator();
      final Activity currentActivity = getCurrentActivity();

      if (frameMetricsAggregator != null && currentActivity != null) {
        try {
          frameMetricsAggregator.add(currentActivity);

          logger.log(SentryLevel.INFO, "FrameMetricsAggregator installed.");
        } catch (Throwable ignored) { // NOPMD - We don't want to crash in any case
          // throws ConcurrentModification when calling addOnFrameMetricsAvailableListener
          // this is a best effort since we can't reproduce it
          logger.log(SentryLevel.ERROR, "Error adding Activity to frameMetricsAggregator.");
        }
      } else {
        logger.log(SentryLevel.INFO, "currentActivity isn't available.");
      }
    } else {
      logger.log(SentryLevel.WARNING, "androidx.core' isn't available as a dependency.");
    }

    try {
      final SentryOptions options = Sentry.getCurrentScopes().getOptions();
      if (options instanceof SentryAndroidOptions) {
        final SentryFrameMetricsCollector collector =
            ((SentryAndroidOptions) options).getFrameMetricsCollector();
        if (collector != null) {
          // Register a no-op listener to ensure frame metrics collection is active.
          // This is needed so that getFramesDelay() has data to query.
          stopFrameMetricsCollection();
          String listenerId =
              collector.startCollection(
                  (startNanos,
                      endNanos,
                      durationNanos,
                      delayNanos,
                      isSlow,
                      isFrozen,
                      refreshRate) -> {});
          if (listenerId != null) {
            frameMetricsCollector = collector;
            frameMetricsListenerId = listenerId;
            logger.log(SentryLevel.INFO, "SentryFrameMetricsCollector listener installed.");
          }
        }
      }
    } catch (Throwable ignored) { // NOPMD - We don't want to crash in any case
      logger.log(SentryLevel.WARNING, "Error starting frame metrics collection.");
    }
  }

  public void disableNativeFramesTracking() {
    if (isFrameMetricsAggregatorAvailable()) {
      frameMetricsAggregator.stop();
      frameMetricsAggregator = null;
    }
    stopFrameMetricsCollection();
  }

  private void stopFrameMetricsCollection() {
    if (frameMetricsCollector != null && frameMetricsListenerId != null) {
      frameMetricsCollector.stopCollection(frameMetricsListenerId);
    }
    frameMetricsCollector = null;
    frameMetricsListenerId = null;
  }

  public void getNewScreenTimeToDisplay(Promise promise) {
    RNSentryTimeToDisplay.getTimeToDisplay(promise, dateProvider, logger);
  }

  private String getProfilingTracesDirPath() {
    if (cacheDirPath == null) {
      cacheDirPath =
          new File(getReactApplicationContext().getCacheDir(), "sentry/react").getAbsolutePath();
    }
    File profilingTraceDir = new File(cacheDirPath, "profiling_trace");
    profilingTraceDir.mkdirs();
    return profilingTraceDir.getAbsolutePath();
  }

  private void initializeAndroidProfiler() {
    if (executorService == null) {
      executorService = new SentryExecutorService();
    }
    final String tracesFilesDirPath = getProfilingTracesDirPath();

    SentryFrameMetricsCollector collector = null;
    try {
      final SentryOptions options = Sentry.getCurrentScopes().getOptions();
      if (options instanceof SentryAndroidOptions) {
        collector = ((SentryAndroidOptions) options).getFrameMetricsCollector();
      }
    } catch (Throwable ignored) { // NOPMD - Best-effort
    }
    if (collector == null) {
      collector = new SentryFrameMetricsCollector(reactApplicationContext, logger, buildInfo);
    }

    androidProfiler.set(
        new AndroidProfiler(
            tracesFilesDirPath,
            (int) SECONDS.toMicros(1) / profilingTracesHz,
            collector,
            () -> executorService,
            logger));
  }

  public WritableMap startProfiling(boolean platformProfilers) {
    final WritableMap result = new WritableNativeMap();
    if (isDestroyed.get()) {
      result.putBoolean("started", false);
      result.putString("error", "React instance is destroyed");
      return result;
    }
    if (androidProfiler.get() == null && platformProfilers) {
      initializeAndroidProfiler();
    }

    try {
      RNSentryHermesSampler.startProfiling();
      // Mark profiling active immediately after enable() succeeds so a concurrent
      // invalidate() observes the running state even if androidProfiler.start() below throws.
      isProfiling.set(true);
      // invalidate() can run between the check above and set(true), and then it saw no profile.
      if (isDestroyed.get()) {
        throw new IllegalStateException("React instance is destroyed");
      }
      final AndroidProfiler profiler = androidProfiler.get();
      if (profiler != null) {
        profiler.start();
        startProfilePerformanceCollection();
      }

      result.putBoolean("started", true);
    } catch (Throwable e) { // NOPMD - We don't want to crash in any case
      // Unconditional: a concurrent invalidate() may already have claimed isProfiling, and
      // stopping is idempotent.
      stopPerformanceCollection();
      // Unwind Hermes if we enabled it but failed before returning. getAndSet(false) makes
      // this idempotent with a concurrent invalidate()/stopProfiling().
      if (isProfiling.getAndSet(false)) {
        try {
          RNSentryHermesSampler.disableProfiling();
        } catch (Throwable ignored) { // NOPMD - Best-effort unwind.
        }
      }
      result.putBoolean("started", false);
      result.putString("error", e.toString());
    }
    return result;
  }

  public WritableMap stopProfiling() {
    final boolean isDebug = ScopesAdapter.getInstance().getOptions().isDebug();
    final WritableMap result = new WritableNativeMap();
    // Claim cleanup ownership atomically. If invalidate() got here first, it already
    // disabled Hermes and collected the Android profiler; there's nothing to return.
    if (!isProfiling.compareAndSet(true, false)) {
      result.putString("error", "Profiling not active");
      return result;
    }
    // Take sole ownership of the AndroidProfiler reference so a concurrent invalidate()
    // cannot also call endAndCollect() on the same instance.
    final AndroidProfiler profiler = androidProfiler.getAndSet(null);
    final @Nullable List<PerformanceCollectionData> performanceCollectionData =
        stopPerformanceCollection();
    File output = null;
    try {
      AndroidProfiler.ProfileEndData end = null;
      if (profiler != null) {
        end = profiler.endAndCollect(false, performanceCollectionData);
      }
      output = RNSentryHermesSampler.stopProfiling(reactApplicationContext.getCacheDir());
      if (isDebug) {
        logger.log(SentryLevel.INFO, "Profile saved to: " + output.getAbsolutePath());
      }
      result.putString("profile", readStringFromFile(output));

      if (end != null) {
        WritableMap androidProfile = new WritableNativeMap();
        byte[] androidProfileBytes =
            FileUtils.readBytesFromFile(end.traceFile.getPath(), maxTraceFileSize);
        String base64AndroidProfile =
            Base64.encodeToString(androidProfileBytes, NO_WRAP | NO_PADDING);

        androidProfile.putString("sampled_profile", base64AndroidProfile);
        androidProfile.putInt("android_api_level", buildInfo.getSdkInfoVersion());
        androidProfile.putString("build_id", getProguardUuid());

        if (end.measurementsMap != null && !end.measurementsMap.isEmpty()) {
          WritableMap measurements = new WritableNativeMap();
          for (Map.Entry<String, ProfileMeasurement> entry : end.measurementsMap.entrySet()) {
            WritableMap measurement = new WritableNativeMap();
            measurement.putString("unit", entry.getValue().getUnit());
            WritableArray values = new WritableNativeArray();
            if (entry.getValue().getValues() != null) {
              for (ProfileMeasurementValue pmv : entry.getValue().getValues()) {
                WritableMap value = new WritableNativeMap();
                value.putString("elapsed_since_start_ns", pmv.getRelativeStartNs());
                value.putDouble("value", pmv.getValue());
                values.pushMap(value);
              }
            }
            measurement.putArray("values", values);
            measurements.putMap(entry.getKey(), measurement);
          }
          androidProfile.putMap("measurements", measurements);
        }

        result.putMap("androidProfile", androidProfile);
      }
    } catch (Throwable e) { // NOPMD - We don't want to crash in any case
      result.putString("error", e.toString());
    } finally {
      if (output != null) {
        try {
          final boolean wasProfileSuccessfullyDeleted = output.delete();
          if (!wasProfileSuccessfullyDeleted) {
            logger.log(SentryLevel.WARNING, "Profile not deleted from:" + output.getAbsolutePath());
          }
        } catch (Throwable e) { // NOPMD - We don't want to crash in any case
          logger.log(SentryLevel.WARNING, "Profile not deleted from:" + output.getAbsolutePath());
        }
      }
    }
    return result;
  }

  /**
   * Cleanup hook invoked when the React instance is destroyed (e.g. Metro reload, orderly Activity
   * teardown). Stops the JS hang tracker and calls HermesSamplingProfiler.disable(), which
   * synchronously joins the sampler's timer thread, so no pthread_kill can fire after the JS thread
   * is torn down.
   *
   * <p>The cleanup must run before React Native joins the JS message queue thread. Bridgeless
   * ReactInstance.destroy() joins the JS thread before it invalidates the native modules, so there
   * the before destroy listener of the React host calls this method first. The module wrappers call
   * it again from invalidate(), which is early enough on the bridge (old-arch CatalystInstance
   * shutdown).
   *
   * <p>See https://github.com/getsentry/sentry-react-native/issues/5441 and
   * https://github.com/facebook/hermes/issues/1853.
   */
  public void invalidate() {
    if (!isDestroyed.getAndSet(true) && beforeDestroyListener != null) {
      beforeDestroyListener.unregister();
    }
    // Crash-critical: stop the JS hang tracker first. stop() ends a running Hermes sample and
    // waits until the tracker thread ends, so its sampler is off before the JS thread exits.
    jsHangTracker.stop();

    // Atomic gate: only one caller (invalidate vs stopProfiling vs a re-entrant invalidate)
    // wins the right to clean up; the rest no-op.
    if (!isProfiling.getAndSet(false)) {
      return;
    }
    // getAndSet(null) atomically snatches the reference so a concurrent stopProfiling()
    // sees null and skips its own endAndCollect() on the same instance.
    final AndroidProfiler profiler = androidProfiler.getAndSet(null);

    // Crash-critical: disable the Hermes sampler first. disable() synchronously joins the
    // timer thread, so once it returns no pthread_kill can fire after the JS thread is
    // joined. Isolated in its own try/catch so a failure in the Android profiler cleanup
    // below cannot skip this call.
    try {
      RNSentryHermesSampler.disableProfiling();
      logger.log(SentryLevel.INFO, "Stopped Hermes sampling profiler on React instance destroy.");
    } catch (Throwable e) { // NOPMD - Guards the JNI boundary; does not catch native SIGABRT.
      logger.log(SentryLevel.WARNING, "Failed to stop Hermes sampling profiler on teardown: " + e);
    }

    // The profile is discarded, but the collection must still be stopped or its timer keeps
    // sampling forever. stopPerformanceCollection() never throws.
    stopPerformanceCollection();

    // Android platform profiler is independent of Hermes; a failure here must not leak
    // back into the Hermes shutdown above. The profile is being discarded; delete the
    // trace file to avoid leaking it in cacheDir.
    if (profiler != null) {
      try {
        final AndroidProfiler.ProfileEndData end = profiler.endAndCollect(false, null);
        if (end != null && end.traceFile != null) {
          try {
            end.traceFile.delete();
          } catch (Throwable ignored) { // NOPMD - File cleanup is best-effort.
          }
        }
      } catch (Throwable e) { // NOPMD - Android profiler cleanup is best-effort on teardown.
        logger.log(SentryLevel.WARNING, "AndroidProfiler cleanup failed during invalidate: " + e);
      }
    }
  }

  /**
   * Starts the performance collection for the profile being started. invalidate() can claim cleanup
   * after isProfiling is set but before the collection id is published, and so miss the collection.
   * Re-checking isProfiling after publishing guarantees that either invalidate() or this method
   * stops it.
   */
  @VisibleForTesting
  void startProfilePerformanceCollection() {
    startPerformanceCollection();
    if (!isProfiling.get()) {
      stopPerformanceCollection();
    }
  }

  /**
   * Starts sampling CPU and memory via the SDK's composite performance collector so the Android
   * profile carries {@code cpu_usage} and {@code memory_footprint} measurements. The collector
   * samples on its own timer thread. Best-effort: the profile still records if this fails.
   */
  @VisibleForTesting
  void startPerformanceCollection() {
    // Stop a leftover collection (start without a matching stop) so its timer doesn't leak.
    stopPerformanceCollection();
    try {
      final String id = UUID.randomUUID().toString();
      ScopesAdapter.getInstance().getOptions().getCompositePerformanceCollector().start(id);
      performanceCollectionId.set(id);
    } catch (Throwable e) { // NOPMD - Measurements are best-effort; the profile still records.
      logger.log(SentryLevel.WARNING, "Failed to start profile performance collection: " + e);
    }
  }

  @VisibleForTesting
  @Nullable
  List<PerformanceCollectionData> stopPerformanceCollection() {
    final String id = performanceCollectionId.getAndSet(null);
    if (id == null) {
      return null; // NOPMD - null means no collection, as endAndCollect expects.
    }
    try {
      return ScopesAdapter.getInstance().getOptions().getCompositePerformanceCollector().stop(id);
    } catch (Throwable e) { // NOPMD - Measurements are best-effort; the profile still records.
      logger.log(SentryLevel.WARNING, "Failed to stop profile performance collection: " + e);
      return null; // NOPMD - null means no collection, as endAndCollect expects.
    }
  }

  private @Nullable String getProguardUuid() {
    if (isProguardDebugMetaLoaded) {
      return proguardUuid;
    }
    isProguardDebugMetaLoaded = true;
    final @Nullable List<Properties> debugMetaList =
        new AssetsDebugMetaLoader(this.getReactApplicationContext(), logger).loadDebugMeta();
    if (debugMetaList == null) {
      return null;
    }

    for (Properties debugMeta : debugMetaList) {
      proguardUuid = DebugMetaPropertiesApplier.getProguardUuid(debugMeta);
      if (proguardUuid != null) {
        logger.log(SentryLevel.INFO, "Proguard uuid found: " + proguardUuid);
        return proguardUuid;
      }
    }

    logger.log(SentryLevel.WARNING, "No proguard uuid found in debug meta properties file!");
    return null;
  }

  static String readStringFromFile(File path) throws IOException {
    try (BufferedReader br = new BufferedReader(new FileReader(path)); ) {

      final StringBuilder text = new StringBuilder();
      String line;
      while ((line = br.readLine()) != null) {
        text.append(line);
        text.append('\n');
      }
      return text.toString();
    }
  }

  public void fetchNativeLogAttributes(Promise promise) {
    final @NotNull SentryOptions options = ScopesAdapter.getInstance().getOptions();
    final @Nullable Context context = this.getReactApplicationContext().getApplicationContext();
    final @Nullable IScope currentScope = InternalSentrySdk.getCurrentScope();
    fetchNativeLogContexts(promise, options, context, currentScope);
  }

  public void fetchNativeDeviceContexts(Promise promise) {
    final @NotNull SentryOptions options = ScopesAdapter.getInstance().getOptions();
    final @Nullable Context context = this.getReactApplicationContext().getApplicationContext();
    final @Nullable IScope currentScope = InternalSentrySdk.getCurrentScope();
    fetchNativeDeviceContexts(promise, options, context, currentScope);
  }

  protected void fetchNativeDeviceContexts(
      Promise promise,
      final @NotNull SentryOptions options,
      final @Nullable Context context,
      final @Nullable IScope currentScope) {
    if (!(options instanceof SentryAndroidOptions)) {
      promise.resolve(null);
      return;
    }
    if (context == null) {
      promise.resolve(null);
      return;
    }

    final @NotNull Map<String, Object> serialized =
        InternalSentrySdk.serializeScope(context, (SentryAndroidOptions) options, currentScope);

    final @Nullable Object serializedBreadcrumbs = serialized.get("breadcrumbs");
    if (serializedBreadcrumbs instanceof List) {
      final List<?> breadcrumbs = (List<?>) serializedBreadcrumbs;
      List<Map<?, ?>> filtered = new ArrayList<>();
      for (Object o : breadcrumbs) {
        if (o instanceof Map) {
          final Map<?, ?> breadcrumb = (Map<?, ?>) o;
          if (!"react-native".equals(breadcrumb.get("origin"))) {
            filtered.add(breadcrumb);
          }
        }
      }
      serialized.put("breadcrumbs", filtered);
    }

    final @Nullable Object deviceContext = RNSentryMapConverter.convertToWritable(serialized);
    promise.resolve(deviceContext);
  }

  // Basically fetchNativeDeviceContexts but filtered to only get contexts info.
  protected void fetchNativeLogContexts(
      Promise promise,
      final @NotNull SentryOptions options,
      final @Nullable Context osContext,
      final @Nullable IScope currentScope) {
    if (!(options instanceof SentryAndroidOptions) || osContext == null) {
      promise.resolve(null);
      return;
    }

    Object contextsObj =
        InternalSentrySdk.serializeScope(osContext, (SentryAndroidOptions) options, currentScope)
            .get("contexts");

    if (!(contextsObj instanceof Map)) {
      promise.resolve(null);
      return;
    }

    @SuppressWarnings("unchecked")
    Map<String, Object> contextsMap = (Map<String, Object>) contextsObj;

    Map<String, Object> contextItems = new HashMap<>();
    if (contextsMap.containsKey("os")) {
      contextItems.put("os", contextsMap.get("os"));
    }

    if (contextsMap.containsKey("device")) {
      contextItems.put("device", contextsMap.get("device"));
    }

    contextItems.put("release", options.getRelease());

    Map<String, Object> logContext = new HashMap<>();
    logContext.put("contexts", contextItems);
    Object filteredContext = RNSentryMapConverter.convertToWritable(logContext);

    promise.resolve(filteredContext);
  }

  public void fetchNativeSdkInfo(Promise promise) {
    final @Nullable SdkVersion sdkVersion =
        ScopesAdapter.getInstance().getOptions().getSdkVersion();
    if (sdkVersion == null) {
      promise.resolve(null);
    } else {
      final WritableMap sdkInfo = new WritableNativeMap();
      sdkInfo.putString("name", sdkVersion.getName());
      sdkInfo.putString("version", sdkVersion.getVersion());
      promise.resolve(sdkInfo);
    }
  }

  public String fetchNativePackageName() {
    return packageInfo.packageName;
  }

  public void getDataFromUri(String uri, Promise promise) {
    final Uri parsedUri;
    try {
      parsedUri = Uri.parse(uri);
    } catch (Exception e) {
      String msg = "Invalid uri: " + uri;
      logger.log(SentryLevel.ERROR, msg);
      promise.reject(new Exception(msg));
      return;
    }

    if (!isAllowedUri(parsedUri, getReactApplicationContext())) {
      String msg = "Unsupported uri scheme or location: " + uri;
      logger.log(SentryLevel.ERROR, msg);
      promise.reject(new Exception(msg));
      return;
    }

    try {
      try (InputStream is =
          getReactApplicationContext().getContentResolver().openInputStream(parsedUri)) {
        if (is == null) {
          String msg = "File not found for uri: " + uri;
          logger.log(SentryLevel.ERROR, msg);
          promise.reject(new Exception(msg));
          return;
        }

        ByteArrayOutputStream byteBuffer = new ByteArrayOutputStream();
        int bufferSize = 1024;
        byte[] buffer = new byte[bufferSize];
        int len;
        while ((len = is.read(buffer)) != -1) {
          byteBuffer.write(buffer, 0, len);
        }
        byte[] byteArray = byteBuffer.toByteArray();
        WritableArray jsArray = Arguments.createArray();
        for (byte b : byteArray) {
          jsArray.pushInt(b & 0xFF);
        }
        promise.resolve(jsArray);
      }
    } catch (IOException e) {
      String msg = "Error reading uri: " + uri + ": " + e.getMessage();
      logger.log(SentryLevel.ERROR, msg);
      promise.reject(new Exception(msg));
    }
  }

  @VisibleForTesting
  static boolean isAllowedUri(@NotNull Uri uri, @Nullable Context ctx) {
    final String scheme = uri.getScheme();
    if (scheme == null) {
      return false;
    }
    final String lowerScheme = scheme.toLowerCase(Locale.ROOT);
    if ("content".equals(lowerScheme)) {
      return isAllowedContentAuthority(uri.getAuthority(), ctx);
    }
    return "file".equals(lowerScheme) && isPathUnderAppDirs(uri.getPath(), ctx);
  }

  // Allowlist is intentionally narrow:
  // - `media` is what the in-SDK image picker flow returns.
  // - the app's own FileProvider is needed when the host app exposes attachments via it.
  // SAF document authorities
  // (com.android.{externalstorage,providers.media,providers.downloads}.documents)
  // are deliberately excluded: authority-only matching would let any caller read any document
  // the app has been granted persistent SAF permission for, without verifying the URI was granted
  // in the current attach flow.
  @VisibleForTesting
  static boolean isAllowedContentAuthority(@Nullable String authority, @Nullable Context ctx) {
    if (authority == null) {
      return false;
    }
    final String lower = authority.toLowerCase(Locale.ROOT);
    if ("media".equals(lower)) {
      return true;
    }
    if (ctx != null) {
      final String pkg = ctx.getPackageName();
      if (pkg != null && lower.equals(pkg.toLowerCase(Locale.ROOT) + ".fileprovider")) {
        return true;
      }
    }
    return false;
  }

  @VisibleForTesting
  static boolean isPathUnderAppDirs(@Nullable String rawPath, @Nullable Context ctx) {
    if (rawPath == null || rawPath.isEmpty()) {
      return false;
    }
    if (ctx == null) {
      return false;
    }
    try {
      final String target = new File(rawPath).getCanonicalPath();
      final File[] roots =
          new File[] {
            ctx.getFilesDir(),
            ctx.getCacheDir(),
            ctx.getExternalFilesDir(null),
            ctx.getExternalCacheDir()
          };
      for (File root : roots) {
        if (root == null) {
          continue;
        }
        final String rootPath = root.getCanonicalPath();
        if (target.equals(rootPath) || target.startsWith(rootPath + File.separator)) {
          return true;
        }
      }
    } catch (IOException e) {
      return false;
    }
    return false;
  }

  public void encodeToBase64(ReadableArray array, Promise promise) {
    byte[] bytes = new byte[array.size()];
    for (int i = 0; i < array.size(); i++) {
      bytes[i] = (byte) array.getInt(i);
    }
    String base64String = android.util.Base64.encodeToString(bytes, android.util.Base64.DEFAULT);
    promise.resolve(base64String);
  }

  public void crashedLastRun(Promise promise) {
    promise.resolve(Sentry.isCrashedLastRun());
  }

  private boolean checkAndroidXAvailability() {
    try {
      Class.forName("androidx.core.app.FrameMetricsAggregator");
      return true;
    } catch (ClassNotFoundException ignored) {
      // androidx.core isn't available.
      return false;
    }
  }

  private boolean isFrameMetricsAggregatorAvailable() {
    return androidXAvailable && frameMetricsAggregator != null;
  }

  public static @Nullable String getURLFromDSN(@Nullable String dsn) {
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

  @TestOnly
  protected void trySetIgnoreErrors(SentryAndroidOptions options, ReadableMap rnOptions) {
    ReadableArray regErrors = null;
    ReadableArray strErrors = null;
    if (rnOptions.hasKey("ignoreErrorsRegex")) {
      regErrors = rnOptions.getArray("ignoreErrorsRegex");
    }
    if (rnOptions.hasKey("ignoreErrorsStr")) {
      strErrors = rnOptions.getArray("ignoreErrorsStr");
    }
    if (regErrors == null && strErrors == null) {
      return;
    }

    int regSize = regErrors != null ? regErrors.size() : 0;
    int strSize = strErrors != null ? strErrors.size() : 0;
    List<String> list = new ArrayList<>(regSize + strSize);
    if (regErrors != null) {
      for (int i = 0; i < regErrors.size(); i++) {
        list.add(regErrors.getString(i));
      }
    }
    if (strErrors != null) {
      // Use the same behaviour of JavaScript instead of Android when dealing with
      // strings.
      for (int i = 0; i < strErrors.size(); i++) {
        String pattern = ".*" + Pattern.quote(strErrors.getString(i)) + ".*";
        list.add(pattern);
      }
    }
    options.setIgnoredErrors(list);
  }
}
