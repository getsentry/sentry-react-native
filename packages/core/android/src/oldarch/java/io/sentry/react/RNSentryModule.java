package io.sentry.react;

import androidx.annotation.Nullable;
import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.bridge.ReadableArray;
import com.facebook.react.bridge.ReadableMap;
import com.facebook.react.bridge.WritableMap;

public class RNSentryModule extends ReactContextBaseJavaModule {

  private final RNSentryModuleImpl impl;

  RNSentryModule(ReactApplicationContext reactContext) {
    super(reactContext);
    this.impl = new RNSentryModuleImpl(reactContext);
  }

  @Override
  public String getName() {
    return RNSentryModuleImpl.NAME;
  }

  @ReactMethod
  public void addListener(String eventType) {
    this.impl.addListener(eventType);
  }

  @ReactMethod
  public void removeListeners(double id) {
    this.impl.removeListeners(id);
  }

  @ReactMethod
  public void initNativeReactNavigationNewFrameTracking(Promise promise) {
    this.impl.initNativeReactNavigationNewFrameTracking(promise);
  }

  @ReactMethod
  public void initNativeSdk(final ReadableMap rnOptions, Promise promise) {
    this.impl.initNativeSdk(rnOptions, promise);
  }

  @ReactMethod
  public void crash() {
    this.impl.crash();
  }

  @ReactMethod
  public void fetchModules(Promise promise) {
    this.impl.fetchModules(promise);
  }

  @ReactMethod
  public void fetchNativeRelease(Promise promise) {
    this.impl.fetchNativeRelease(promise);
  }

  @ReactMethod
  public void fetchNativeAppStart(Promise promise) {
    this.impl.fetchNativeAppStart(promise);
  }

  @ReactMethod
  public void fetchNativeFrames(Promise promise) {
    this.impl.fetchNativeFrames(promise);
  }

  @ReactMethod
  public void fetchNativeFramesDelay(
      double startTimestampSeconds, double endTimestampSeconds, Promise promise) {
    this.impl.fetchNativeFramesDelay(startTimestampSeconds, endTimestampSeconds, promise);
  }

  @ReactMethod
  public void captureEnvelope(String rawBytes, ReadableMap options, Promise promise) {
    this.impl.captureEnvelope(rawBytes, options, promise);
  }

  @ReactMethod
  public void captureScreenshot(Promise promise) {
    this.impl.captureScreenshot(promise);
  }

  @ReactMethod
  public void fetchViewHierarchy(Promise promise) {
    this.impl.fetchViewHierarchy(promise);
  }

  @ReactMethod
  public void setUser(final ReadableMap user, final ReadableMap otherUserKeys) {
    this.impl.setUser(user, otherUserKeys);
  }

  @ReactMethod
  public void addBreadcrumb(final ReadableMap breadcrumb) {
    this.impl.addBreadcrumb(breadcrumb);
  }

  @ReactMethod
  public void clearBreadcrumbs() {
    this.impl.clearBreadcrumbs();
  }

  @ReactMethod
  public void setExtra(String key, String extra) {
    this.impl.setExtra(key, extra);
  }

  @ReactMethod
  public void setContext(final String key, final ReadableMap context) {
    this.impl.setContext(key, context);
  }

  @ReactMethod
  public void removeContext(final String key) {
    this.impl.removeContext(key);
  }

  @ReactMethod
  public void setTag(String key, String value) {
    this.impl.setTag(key, value);
  }

  @ReactMethod
  public void addFeatureFlag(String name, boolean value) {
    this.impl.addFeatureFlag(name, value);
  }

  @ReactMethod
  public void clearFeatureFlags() {
    this.impl.clearFeatureFlags();
  }

  @ReactMethod
  public void setAttribute(String key, String value) {
    this.impl.setAttribute(key, value);
  }

  @ReactMethod
  public void setAttributes(ReadableMap attributes) {
    this.impl.setAttributes(attributes);
  }

  @ReactMethod
  public void removeAttribute(String key) {
    this.impl.removeAttribute(key);
  }

  @ReactMethod
  public void closeNativeSdk(Promise promise) {
    this.impl.closeNativeSdk(promise);
  }

  @ReactMethod
  public void enableNativeFramesTracking() {
    this.impl.enableNativeFramesTracking();
  }

  @ReactMethod
  public void disableNativeFramesTracking() {
    this.impl.disableNativeFramesTracking();
  }

  @ReactMethod
  public void fetchNativeDeviceContexts(Promise promise) {
    this.impl.fetchNativeDeviceContexts(promise);
  }

  @ReactMethod
  public void fetchNativeLogAttributes(Promise promise) {
    this.impl.fetchNativeLogAttributes(promise);
  }

  @ReactMethod
  public void fetchNativeSdkInfo(Promise promise) {
    this.impl.fetchNativeSdkInfo(promise);
  }

  @ReactMethod(isBlockingSynchronousMethod = true)
  public WritableMap startProfiling(boolean platformProfilers) {
    return this.impl.startProfiling(platformProfilers);
  }

  @ReactMethod(isBlockingSynchronousMethod = true)
  public WritableMap stopProfiling() {
    return this.impl.stopProfiling();
  }

  @ReactMethod(isBlockingSynchronousMethod = true)
  public String fetchNativePackageName() {
    return this.impl.fetchNativePackageName();
  }

  @ReactMethod(isBlockingSynchronousMethod = true)
  public WritableMap fetchNativeStackFramesBy(ReadableArray instructionsAddr) {
    // Not used on Android
    return null;
  }

  @ReactMethod
  public void captureReplay(boolean isHardCrash, Promise promise) {
    this.impl.captureReplay(isHardCrash, promise);
  }

  @ReactMethod(isBlockingSynchronousMethod = true)
  public String getCurrentReplayId() {
    return this.impl.getCurrentReplayId();
  }

  @ReactMethod
  public void startReplay(Promise promise) {
    this.impl.startReplay(promise);
  }

  @ReactMethod
  public void startReplayBuffering(Promise promise) {
    this.impl.startReplayBuffering(promise);
  }

  @ReactMethod
  public void stopReplay(Promise promise) {
    this.impl.stopReplay(promise);
  }

  @ReactMethod
  public void pauseReplay(Promise promise) {
    this.impl.pauseReplay(promise);
  }

  @ReactMethod
  public void resumeReplay(Promise promise) {
    this.impl.resumeReplay(promise);
  }

  @ReactMethod
  public void pauseReplayTouchTracking(Promise promise) {
    this.impl.pauseReplayTouchTracking(promise);
  }

  @ReactMethod
  public void resumeReplayTouchTracking(Promise promise) {
    this.impl.resumeReplayTouchTracking(promise);
  }

  @ReactMethod
  public void flushReplay(Promise promise) {
    this.impl.flushReplay(promise);
  }

  @ReactMethod
  public void startProfiler(Promise promise) {
    this.impl.startProfiler(promise);
  }

  @ReactMethod(isBlockingSynchronousMethod = true)
  public String getCurrentThreadId() {
    return this.impl.getCurrentThreadId();
  }

  @ReactMethod
  public void stopProfiler(Promise promise) {
    this.impl.stopProfiler(promise);
  }

  @ReactMethod
  public void registerReplayTraceId(String traceId) {
    this.impl.registerReplayTraceId(traceId);
  }

  @ReactMethod
  public void crashedLastRun(Promise promise) {
    this.impl.crashedLastRun(promise);
  }

  @ReactMethod
  public void getNewScreenTimeToDisplay(Promise promise) {
    this.impl.getNewScreenTimeToDisplay(promise);
  }

  @ReactMethod
  public void getDataFromUri(String uri, Promise promise) {
    this.impl.getDataFromUri(uri, promise);
  }

  @ReactMethod
  public void encodeToBase64(ReadableArray array, Promise promise) {
    this.impl.encodeToBase64(array, promise);
  }

  @ReactMethod
  public void popTimeToDisplayFor(String key, Promise promise) {
    this.impl.popTimeToDisplayFor(key, promise);
  }

  @ReactMethod
  public boolean setActiveSpanId(String spanId) {
    return this.impl.setActiveSpanId(spanId);
  }

  @ReactMethod(isBlockingSynchronousMethod = true)
  public boolean setCurrentScopePropagationContext(ReadableMap ctx) {
    return this.impl.setCurrentScopePropagationContext(ctx);
  }

  @ReactMethod
  public void enableShakeDetection() {
    this.impl.enableShakeDetection();
  }

  @ReactMethod
  public void disableShakeDetection() {
    this.impl.disableShakeDetection();
  }

  @ReactMethod
  public void pauseAppHangTracking() {
    this.impl.pauseAppHangTracking();
  }

  @ReactMethod
  public void resumeAppHangTracking() {
    this.impl.resumeAppHangTracking();
  }

  @ReactMethod
  public void startJsHangTracking(double timeoutIntervalMs, @Nullable String bundleDebugId) {
    this.impl.startJsHangTracking(timeoutIntervalMs, bundleDebugId);
  }

  @ReactMethod
  public void stopJsHangTracking() {
    this.impl.stopJsHangTracking();
  }

  @ReactMethod
  public void setAttachJsHangFlamegraph(boolean enabled) {
    this.impl.setAttachJsHangFlamegraph(enabled);
  }

  @Override
  public void invalidate() {
    this.impl.invalidate();
    super.invalidate();
  }
}
