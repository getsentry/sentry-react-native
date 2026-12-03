import { timestampInSeconds } from '@sentry/core';

import { RN_GLOBAL_OBJ } from './worldwide';

interface PerformanceLike {
  timeOrigin?: number;
}

/**
 * Makes `@sentry/core` timestamp spans and logs with `Date.now()` instead of
 * `timeOrigin + performance.now()`, without changing `performance.timeOrigin` for the app.
 *
 * React Native computes `timeOrigin` once, but `performance.now()` does not advance while
 * the device sleeps (`mach_absolute_time` on iOS, `CLOCK_MONOTONIC` on Android). After a
 * sleep, `timeOrigin + performance.now()` lags the wall clock by the total sleep time, so
 * span and log timestamps move into the past and no longer match native and error
 * timestamps. On iOS the two clocks can already differ by the device uptime at start.
 *
 * `@sentry/core` selects its clock on the first `timestampInSeconds()` call, and its
 * `Date.now()` clock never reads `performance` again. So this hides `timeOrigin` only for
 * that first call. It must run before any other `@sentry/core` timestamp, i.e. before
 * `initAndBind`.
 */
export function forceWallClockTimestamps(): void {
  const performance = (RN_GLOBAL_OBJ as { performance?: PerformanceLike }).performance;
  if (!performance?.timeOrigin) {
    return;
  }

  const ownTimeOrigin = Object.getOwnPropertyDescriptor(performance, 'timeOrigin');
  try {
    Object.defineProperty(performance, 'timeOrigin', { configurable: true, value: 0 });
  } catch (_e) {
    // A non-configurable timeOrigin keeps the performance clock.
    return;
  }

  timestampInSeconds();

  if (ownTimeOrigin) {
    Object.defineProperty(performance, 'timeOrigin', ownTimeOrigin);
  } else {
    delete performance.timeOrigin;
  }
}
