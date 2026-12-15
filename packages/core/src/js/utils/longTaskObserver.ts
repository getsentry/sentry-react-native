import type { Client } from '@sentry/core';

import { dateTimestampInSeconds, debug, timestampInSeconds } from '@sentry/core';

import { RN_GLOBAL_OBJ } from './worldwide';

export interface LongTaskEntry {
  /** In seconds, on the SDK clock. */
  startTimestamp: number;
  /** In seconds, on the `Date.now()` clock that breadcrumbs use. It can drift from the SDK clock. */
  startDateTimestamp: number;
  durationMs: number;
}

/**
 * Checks if React Native reports long tasks.
 */
export const supportsLongTasks = (): boolean => {
  try {
    // Reading the lazy global loads the RN module, and `supportedEntryTypes` calls into native code.
    const { PerformanceObserver, performance } = RN_GLOBAL_OBJ;
    // `supportedEntryTypes` always lists `longtask`, but only the bridgeless runtime scheduler reports long tasks.
    return (
      RN_GLOBAL_OBJ.RN$Bridgeless === true &&
      !!performance &&
      !!PerformanceObserver?.supportedEntryTypes?.includes('longtask')
    );
  } catch (error) {
    debug.warn('Failed to check the support of long tasks.', error);
    return false;
  }
};

/**
 * Observes the long tasks of the JS thread, including the long tasks before the call.
 * Call it only when {@link supportsLongTasks} returns `true`.
 *
 * `onLongTasks` gets the entries that React Native delivers, with `pending: false`. React Native delivers them
 * with idle priority, often long after the task ends, so the returned function reads the entries that are not
 * delivered yet and passes them with `pending: true`.
 *
 * Returns `undefined` when the observer fails to start.
 */
export const observeLongTasks = (
  client: Client,
  logPrefix: string,
  onLongTasks: (longTasks: LongTaskEntry[], pending: boolean) => void,
): (() => void) | undefined => {
  const { PerformanceObserver, performance } = RN_GLOBAL_OBJ;
  if (!PerformanceObserver || !performance) {
    return undefined;
  }

  try {
    const convert = (entries: ReadonlyArray<{ startTime: number; duration: number }>): LongTaskEntry[] => {
      // Entry times use the `performance.now()` clock. Converting them relative to now matches the SDK
      // timestamps also when the SDK ignores an unreliable `performance.timeOrigin`.
      const nowSeconds = timestampInSeconds();
      const nowDateSeconds = dateTimestampInSeconds();
      const nowMs = performance.now();
      return entries.map(({ startTime, duration }) => ({
        startTimestamp: nowSeconds - (nowMs - startTime) / 1000,
        startDateTimestamp: nowDateSeconds - (nowMs - startTime) / 1000,
        durationMs: duration,
      }));
    };

    const observer = new PerformanceObserver(list => onLongTasks(convert(list.getEntries()), false));
    observer.observe({ type: 'longtask', buffered: true });
    client.on('close', () => observer.disconnect());

    return () => {
      try {
        onLongTasks(convert(observer.takeRecords()), true);
      } catch (error) {
        debug.warn(`[${logPrefix}] Failed to read pending long tasks.`, error);
      }
    };
  } catch (error) {
    debug.warn(`[${logPrefix}] Failed to observe long tasks.`, error);
    return undefined;
  }
};
