package io.sentry.react;

import android.content.Context;
import io.sentry.ILogger;
import io.sentry.SentryLevel;
import java.lang.reflect.Proxy;
import org.jetbrains.annotations.NotNull;
import org.jetbrains.annotations.Nullable;

/**
 * Runs an action before the bridgeless React instance is destroyed, while the JS thread still runs.
 *
 * <p>Bridgeless {@code ReactInstance.destroy()} quits and joins the JS thread before it invalidates
 * the native modules, so {@code invalidate()} is too late to turn off the Hermes sampler
 * (https://github.com/facebook/hermes/issues/1853). {@code ReactHost.addBeforeDestroyListener},
 * from React Native 0.73, runs before that on reload and on destroy. The SDK compiles against the
 * app's React Native version, so it reaches the API through reflection. {@code proguard-rules.pro}
 * keeps these members in minified apps.
 */
final class RNSentryBeforeDestroyListener {
  private static final String FUNCTION0 = "kotlin.jvm.functions.Function0";

  private final @NotNull Object reactHost;
  private final @NotNull Object listener;

  private RNSentryBeforeDestroyListener(
      final @NotNull Object reactHost, final @NotNull Object listener) {
    this.reactHost = reactHost;
    this.listener = listener;
  }

  /**
   * Registers {@code action} with the React host of a bridgeless {@code reactContext}. Returns null
   * on the bridge, before React Native 0.73, or without a React host, where {@code invalidate()} is
   * the only cleanup.
   */
  static @Nullable RNSentryBeforeDestroyListener register(
      final @NotNull Context reactContext,
      final @NotNull Runnable action,
      final @NotNull ILogger logger) {
    if (!isBridgeless(reactContext)) {
      return null;
    }
    try {
      final @Nullable Context application = reactContext.getApplicationContext();
      if (application == null) {
        return null;
      }
      final @Nullable Object reactHost =
          application.getClass().getMethod("getReactHost").invoke(application);
      if (reactHost == null) {
        return null;
      }
      final Class<?> function0 = Class.forName(FUNCTION0);
      final Object unit = Class.forName("kotlin.Unit").getField("INSTANCE").get(null);
      final Object listener =
          Proxy.newProxyInstance(
              function0.getClassLoader(),
              new Class<?>[] {function0},
              (proxy, method, args) -> {
                switch (method.getName()) {
                  case "invoke":
                    try {
                      action.run();
                    } catch (Throwable e) { // NOPMD - We don't want to crash in any case
                      logger.log(SentryLevel.WARNING, "Before destroy cleanup failed.", e);
                    }
                    return unit;
                  case "equals":
                    return proxy == args[0]; // NOPMD - A listener equals only itself.
                  case "hashCode":
                    return System.identityHashCode(proxy);
                  case "toString":
                    return "RNSentryBeforeDestroyListener";
                  default:
                    return null;
                }
              });
      reactHost
          .getClass()
          .getMethod("addBeforeDestroyListener", function0)
          .invoke(reactHost, listener);
      return new RNSentryBeforeDestroyListener(reactHost, listener);
    } catch (Throwable e) { // NOPMD - We don't want to crash in any case
      logger.log(SentryLevel.WARNING, "Failed to register a before destroy listener.", e);
      return null;
    }
  }

  /** Removes the listener, so the long-lived React host does not keep a destroyed module. */
  void unregister() {
    try {
      reactHost
          .getClass()
          .getMethod("removeBeforeDestroyListener", Class.forName(FUNCTION0))
          .invoke(reactHost, listener);
    } catch (Throwable ignored) { // NOPMD - Best-effort cleanup.
    }
  }

  private static boolean isBridgeless(final @NotNull Context reactContext) {
    try {
      final Object result = reactContext.getClass().getMethod("isBridgeless").invoke(reactContext);
      return Boolean.TRUE.equals(result);
    } catch (Throwable e) { // NOPMD - React Native before 0.73 has no bridgeless mode.
      return false;
    }
  }
}
