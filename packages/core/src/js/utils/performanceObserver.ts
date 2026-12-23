import type { Client } from '@sentry/core';

import { dateTimestampInSeconds, debug, timestampInSeconds } from '@sentry/core';

import type { RawPerformanceEntry } from './worldwide';

import { RN_GLOBAL_OBJ } from './worldwide';

export interface ObservedEntry {
  name: string;
  entryType: string;
  /** In seconds, on the SDK clock. */
  startTimestamp: number;
  /** In seconds, on the `Date.now()` clock that breadcrumbs use. It can drift from the SDK clock. */
  startDateTimestamp: number;
  durationMs: number;
  /** In seconds, on the SDK clock. Only `event` entries have it. */
  processingStart?: number;
  /** In seconds, on the SDK clock. Only `event` entries have it. */
  processingEnd?: number;
}

/**
 * Checks if `PerformanceObserver` reports all the entry types.
 */
export const supportsEntryTypes = (entryTypes: string[]): boolean => {
  try {
    // Reading the lazy global loads the RN module, and `supportedEntryTypes` calls into native code.
    const { PerformanceObserver, performance } = RN_GLOBAL_OBJ;
    const supportedEntryTypes = PerformanceObserver?.supportedEntryTypes;
    return !!performance && !!supportedEntryTypes && entryTypes.every(type => supportedEntryTypes.includes(type));
  } catch (error) {
    debug.warn('Failed to read the supported performance entry types.', error);
    return false;
  }
};

/**
 * Checks if React Native reports long tasks.
 */
export const supportsLongTasks = (): boolean =>
  // `supportedEntryTypes` always lists `longtask`, but only the bridgeless runtime scheduler reports long tasks.
  RN_GLOBAL_OBJ.RN$Bridgeless === true && supportsEntryTypes(['longtask']);

/**
 * Observes the performance entries of the types, including the entries before the call.
 * Call it only when the environment supports the types.
 *
 * `onEntries` gets the entries that React Native delivers, with `pending: false`. React Native delivers them
 * with idle priority, often long after they happen, so the returned function reads the entries that are not
 * delivered yet and passes them with `pending: true`. The returned function does not throw.
 *
 * Returns `undefined` when the observer fails to start.
 */
export const observePerformanceEntries = (
  client: Client,
  logPrefix: string,
  entryTypes: string[],
  onEntries: (entries: ObservedEntry[], pending: boolean) => void,
  { durationThreshold }: { durationThreshold?: number } = {},
): (() => void) | undefined => {
  const { PerformanceObserver, performance } = RN_GLOBAL_OBJ;
  if (!PerformanceObserver || !performance) {
    return undefined;
  }

  try {
    const convert = (entries: ReadonlyArray<RawPerformanceEntry>): ObservedEntry[] => {
      // Entry times use the `performance.now()` clock. Converting them relative to now matches the SDK
      // timestamps also when the SDK ignores an unreliable `performance.timeOrigin`.
      const nowSeconds = timestampInSeconds();
      const nowDateSeconds = dateTimestampInSeconds();
      const nowMs = performance.now();
      const toSeconds = (time: number): number => nowSeconds - (nowMs - time) / 1000;
      return entries.map(({ name = '', entryType = '', startTime, duration, processingStart, processingEnd }) => ({
        name,
        entryType,
        startTimestamp: toSeconds(startTime),
        startDateTimestamp: nowDateSeconds - (nowMs - startTime) / 1000,
        durationMs: duration,
        ...(processingStart !== undefined && { processingStart: toSeconds(processingStart) }),
        ...(processingEnd !== undefined && { processingEnd: toSeconds(processingEnd) }),
      }));
    };

    const observer = new PerformanceObserver(list => onEntries(convert(list.getEntries()), false));
    for (const type of entryTypes) {
      observer.observe({ type, buffered: true, ...(durationThreshold !== undefined && { durationThreshold }) });
    }
    client.on('close', () => observer.disconnect());

    return () => {
      try {
        onEntries(convert(observer.takeRecords()), true);
      } catch (error) {
        debug.warn(`[${logPrefix}] Failed to read pending performance entries.`, error);
      }
    };
  } catch (error) {
    debug.warn(`[${logPrefix}] Failed to observe performance entries.`, error);
    return undefined;
  }
};
