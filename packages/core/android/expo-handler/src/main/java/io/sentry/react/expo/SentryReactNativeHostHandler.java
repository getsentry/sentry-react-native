package io.sentry.react.expo;

import androidx.annotation.NonNull;
import expo.modules.core.interfaces.ReactNativeHostHandler;
import io.sentry.Sentry;
import io.sentry.SentryEvent;
import io.sentry.SentryLevel;
import io.sentry.SentryOptions;
import io.sentry.UncaughtExceptionHandlerIntegration.UncaughtExceptionHint;
import io.sentry.exception.ExceptionMechanismException;
import io.sentry.protocol.Mechanism;
import io.sentry.protocol.SentryId;
import io.sentry.util.HintUtils;

/**
 * Captures native Android exceptions that are routed through Expo's {@code
 * ExpoReactHostDelegate.handleInstanceException}.
 *
 * <p>On Expo SDK 53+, certain native exceptions (e.g., IllegalStateException from Fabric's
 * SurfaceMountingManager) are caught by React Native and routed to {@code handleInstanceException}.
 * Expo's implementation iterates registered host handlers but does not rethrow when at least one
 * handler is registered, so the exception never reaches Java's {@code UncaughtExceptionHandler}
 * which Sentry relies on for crash capture.
 *
 * <p>This handler captures those exceptions with an unhandled mechanism, so they appear as crashes
 * in Sentry. Without expo-updates, it also waits until the crash is stored and then rethrows the
 * exception. With expo-updates, it only captures it, because expo-updates may recover.
 */
public class SentryReactNativeHostHandler implements ReactNativeHostHandler {

  private static final String MECHANISM_TYPE = "expoReactHost";
  private static final String EXPO_UPDATES_MARKER_CLASS = "expo.modules.updates.UpdatesPackage";

  @Override
  public void onReactInstanceException(boolean useDeveloperSupport, @NonNull Exception exception) {
    if (useDeveloperSupport) {
      return;
    }

    final boolean rethrow = !isExpoUpdatesPresent();

    if (Sentry.isEnabled()) {
      try {
        final Mechanism mechanism = new Mechanism();
        mechanism.setType(MECHANISM_TYPE);
        mechanism.setHandled(false);

        final ExceptionMechanismException mechanismException =
            new ExceptionMechanismException(mechanism, exception, Thread.currentThread());

        if (rethrow) {
          captureCrashAndWaitForDisk(mechanismException);
        } else {
          // expo-updates may recover, or crash the app from its own thread. Waiting here can't
          // delay that.
          Sentry.captureException(mechanismException);
        }
      } catch (Throwable ignored) { // NOPMD - We don't want to crash in any case
        // ignore
      }
    }

    // Restore React Native's default crash behavior that Expo's host-handler loop swallows when at
    // least one handler is registered.
    if (rethrow) {
      sneakyThrow(exception);
    }
  }

  /**
   * Captures the crash and blocks until the event is on disk, or the flush timeout is reached.
   *
   * <p>The SDK's uncaught exception handler drops the rethrown exception as a duplicate, so nothing
   * else waits for this event before the process is killed.
   */
  private static void captureCrashAndWaitForDisk(@NonNull ExceptionMechanismException exception) {
    final SentryOptions options = Sentry.getCurrentScopes().getOptions();
    final SentryEvent event = new SentryEvent(exception);
    event.setLevel(SentryLevel.FATAL);

    final CrashHint crashHint = new CrashHint(options, event.getEventId());
    final SentryId capturedId =
        Sentry.captureEvent(event, HintUtils.createWithTypeCheckHint(crashHint));
    if (!SentryId.EMPTY_ID.equals(capturedId)) {
      crashHint.waitFlush();
    }
  }

  /**
   * Gets the same treatment as an uncaught exception, but always waits for the event. The base
   * class waits for the active transaction instead, which times out if that one is never stored.
   */
  private static final class CrashHint extends UncaughtExceptionHint {
    private final SentryId crashEventId;

    CrashHint(@NonNull SentryOptions options, SentryId crashEventId) {
      super(options.getFlushTimeoutMillis(), options.getLogger());
      this.crashEventId = crashEventId;
    }

    @Override
    public boolean isFlushable(SentryId eventId) {
      return crashEventId != null && crashEventId.equals(eventId);
    }
  }

  // Visible for testing.
  boolean isExpoUpdatesPresent() {
    try {
      Class.forName(EXPO_UPDATES_MARKER_CLASS, false, getClass().getClassLoader());
      return true;
    } catch (ClassNotFoundException e) {
      return false;
    }
  }

  @SuppressWarnings("unchecked")
  private static <E extends Throwable> void sneakyThrow(@NonNull Throwable t) throws E {
    throw (E) t;
  }
}
