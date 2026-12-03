import { RN_GLOBAL_OBJ } from './worldwide';

interface PerformanceLike {
  timeOrigin?: number;
}

/**
 * Neutralizes `performance.timeOrigin` so `@sentry/core` timestamps spans and logs with
 * `Date.now()` instead of `timeOrigin + performance.now()`.
 *
 * React Native computes `timeOrigin` once, but `performance.now()` does not advance while
 * the device sleeps (`mach_absolute_time` on iOS, `CLOCK_MONOTONIC` on Android). After a
 * sleep, `timeOrigin + performance.now()` lags the wall clock by the total sleep time, so
 * span and log timestamps move into the past and no longer match native and error
 * timestamps. On iOS the two clocks can already differ by the device uptime at start.
 *
 * Must run before the first `@sentry/core` timestamp (it caches the clock on first use),
 * i.e. before `initAndBind`.
 */
export function forceWallClockTimestamps(): void {
  const performance = (RN_GLOBAL_OBJ as { performance?: PerformanceLike }).performance;
  if (!performance?.timeOrigin) {
    return;
  }

  try {
    // A falsy timeOrigin makes `@sentry/core`'s createUnixTimestampInSecondsFunc use Date.now.
    Object.defineProperty(performance, 'timeOrigin', {
      configurable: true,
      value: 0,
    });
  } catch (_e) {
    // A non-configurable timeOrigin keeps the performance clock.
  }
}
