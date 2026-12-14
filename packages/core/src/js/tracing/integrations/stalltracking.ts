import type { Client, Integration, Span } from '@sentry/core';
import type { AppStateStatus } from 'react-native';

import { debug, spanIsSampled, spanToJSON, timestampInSeconds } from '@sentry/core';
import { AppState } from 'react-native';

import { STALL_COUNT, STALL_LONGEST_TIME, STALL_TOTAL_TIME } from '../../measurements';
import { isRootSpan } from '../../utils/span';
import { RN_GLOBAL_OBJ } from '../../utils/worldwide';
import { setSpanMeasurement } from '../utils';

const INTEGRATION_NAME = 'StallTracking';

/** How long between each iteration in the event loop tracker timeout */
const LOOP_TIMEOUT_INTERVAL_MS = 50;
/** Limit for how many transactions the stall tracker will track at a time to prevent leaks due to transactions not being finished */
const MAX_RUNNING_TRANSACTIONS = 10;
/** Caps the memory of the stalls kept for the transactions that have not ended yet. */
const MAX_STALLS = 1000;

interface Stall {
  /** In seconds, on the SDK clock. */
  startTimestamp: number;
  durationMs: number;
}

/**
 * Adds the `stall_count`, `stall_total_time` and `stall_longest_time` measurements to transactions.
 * A stall is a time when the JS thread is blocked.
 *
 * On React Native 0.82 or newer in bridgeless mode, the stalls are the long tasks that React Native reports to
 * `PerformanceObserver`. In other environments, a timer runs every `LOOP_TIMEOUT_INTERVAL_MS` and a stall is the delay of the timer,
 * as in the `JSEventLoopWatchdog` of React Native:
 * https://github.com/facebook/react-native/blob/006f5afe120c290a37cf6ff896748fbc062bf7ed/Libraries/Interaction/JSEventLoopWatchdog.js
 *
 * Only the part of a stall inside the transaction counts toward its measurements.
 */
export const stallTrackingIntegration = ({
  minimumStallThresholdMs = 50,
}: {
  /**
   * How long in milliseconds the JS thread can be blocked before the SDK reports a "stall."
   * React Native 0.82 and newer reports only blocks of 50 ms or longer, so a lower value has no effect there.
   * @default 50
   */
  minimumStallThresholdMs?: number;
} = {}): Integration => {
  const rootSpans: Span[] = [];
  const stalls: Stall[] = [];
  let takeLongTasks: (() => void) | undefined;

  const recordStall = (startTimestamp: number, durationMs: number): void => {
    if (durationMs < minimumStallThresholdMs || rootSpans.length === 0) {
      return;
    }
    stalls.push({ startTimestamp, durationMs });
    if (stalls.length > MAX_STALLS) {
      stalls.shift();
    }
  };

  const state: {
    isTracking: boolean;
    timeout: ReturnType<typeof setTimeout> | null;
    isBackground: boolean;
    /** Switch that enables the iteration once app moves from background to foreground. */
    backgroundEventListener: (appState: AppStateStatus) => void;
    /** The last timestamp the iteration ran in milliseconds */
    lastIntervalMs: number;
    /**
     * Iteration of the stall tracking interval. Measures how long the timer strayed from its expected time of running, and how
     * long the stall is for.
     */
    iteration: () => void;
  } = {
    isTracking: false,
    timeout: null,
    isBackground: false,
    lastIntervalMs: 0,
    backgroundEventListener: (appState: AppStateStatus): void => {
      if (appState === ('active' as AppStateStatus)) {
        state.isBackground = false;
        if (state.timeout != null) {
          state.lastIntervalMs = timestampInSeconds() * 1000;
          state.iteration();
        }
      } else {
        state.isBackground = true;
        state.timeout !== null && clearTimeout(state.timeout);
      }
    },
    iteration: (): void => {
      const now = timestampInSeconds() * 1000;
      const stallTime = now - state.lastIntervalMs - LOOP_TIMEOUT_INTERVAL_MS;
      recordStall((now - stallTime) / 1000, stallTime);

      state.lastIntervalMs = now;

      if (state.isTracking && !state.isBackground) {
        state.timeout = setTimeout(state.iteration, LOOP_TIMEOUT_INTERVAL_MS);
      }
    },
  };

  const setup = (client: Client): void => {
    takeLongTasks = observeLongTasks(client, recordStall);
    if (!takeLongTasks && AppState?.isAvailable) {
      AppState.addEventListener('change', state.backgroundEventListener);
    }

    client.on('spanStart', _onSpanStart);
    client.on('spanEnd', _onSpanEnd);
  };

  const _onSpanStart = (rootSpan: Span): void => {
    if (!isRootSpan(rootSpan) || !spanIsSampled(rootSpan)) {
      return;
    }

    if (rootSpans.includes(rootSpan)) {
      debug.error(
        '[StallTracking] Tried to start stall tracking on a transaction already being tracked. Measurements might be lost.',
      );
      return;
    }

    if (!takeLongTasks) {
      _startTracking();
    }
    rootSpans.push(rootSpan);
    if (rootSpans.length > MAX_RUNNING_TRANSACTIONS) {
      rootSpans.shift();
    }
  };

  const _onSpanEnd = (rootSpan: Span): void => {
    if (!isRootSpan(rootSpan)) {
      return;
    }

    // React Native delivers long tasks to the observer with idle priority, often after the transaction ends.
    takeLongTasks?.();

    const index = rootSpans.indexOf(rootSpan);
    if (index === -1) {
      debug.log('[StallTracking] Stall measurements were not added to the transaction because it was not tracked.');
      return;
    }
    rootSpans.splice(index, 1);

    // The end of an idle transaction is trimmed to its last child, so only the stalls before that end count.
    const { start_timestamp: startTimestamp, timestamp: endTimestamp = timestampInSeconds() } = spanToJSON(rootSpan);
    let stallCount = 0;
    let totalStallTime = 0;
    let longestStallTime = 0;
    for (const stall of stalls) {
      if (stall.startTimestamp < endTimestamp && stallEnd(stall) > startTimestamp) {
        const stallTime =
          stall.durationMs -
          Math.max(0, startTimestamp - stall.startTimestamp) * 1000 -
          Math.max(0, stallEnd(stall) - endTimestamp) * 1000;
        stallCount += 1;
        totalStallTime += stallTime;
        longestStallTime = Math.max(longestStallTime, stallTime);
      }
    }

    _removeUnusedStalls();

    setSpanMeasurement(rootSpan, STALL_COUNT, stallCount, 'none');
    setSpanMeasurement(rootSpan, STALL_TOTAL_TIME, totalStallTime, 'millisecond');
    setSpanMeasurement(rootSpan, STALL_LONGEST_TIME, longestStallTime, 'millisecond');
  };

  const _removeUnusedStalls = (): void => {
    if (rootSpans.length === 0) {
      _stopTracking();
      stalls.length = 0;
      return;
    }

    const earliestStart = Math.min(...rootSpans.map(span => spanToJSON(span).start_timestamp));
    const firstUsed = stalls.findIndex(stall => stallEnd(stall) > earliestStart);
    stalls.splice(0, firstUsed === -1 ? stalls.length : firstUsed);
  };

  /**
   * Start tracking stalls
   */
  const _startTracking = (): void => {
    if (!state.isTracking) {
      state.isTracking = true;
      state.lastIntervalMs = Math.floor(timestampInSeconds() * 1000);

      state.iteration();
    }
  };

  /**
   * Stops the stall tracking interval.
   */
  const _stopTracking = (): void => {
    state.isTracking = false;

    if (state.timeout !== null) {
      clearTimeout(state.timeout);
      state.timeout = null;
    }
  };

  return {
    name: INTEGRATION_NAME,
    setup,

    /** For testing only @private */
    _internalState: state,
  } as Integration;
};

const stallEnd = (stall: Stall): number => stall.startTimestamp + stall.durationMs / 1000;

/**
 * Observes the long tasks of the JS thread and returns a function that records the pending long tasks.
 * Returns `undefined` when React Native does not report long tasks.
 */
const observeLongTasks = (
  client: Client,
  recordStall: (startTimestamp: number, durationMs: number) => void,
): (() => void) | undefined => {
  try {
    // Reading the lazy global loads the RN module, and `supportedEntryTypes` calls into native code.
    const { PerformanceObserver, performance } = RN_GLOBAL_OBJ;
    // `supportedEntryTypes` always lists `longtask`, but only the bridgeless runtime scheduler reports long tasks.
    if (
      RN_GLOBAL_OBJ.RN$Bridgeless !== true ||
      !performance ||
      !PerformanceObserver?.supportedEntryTypes?.includes('longtask')
    ) {
      return undefined;
    }

    const record = (entries: ReadonlyArray<{ startTime: number; duration: number }>): void => {
      // Entry times use the `performance.now()` clock, so they are converted relative to now to the SDK clock.
      const nowSeconds = timestampInSeconds();
      const nowMs = performance.now();
      for (const { startTime, duration } of entries) {
        recordStall(nowSeconds - (nowMs - startTime) / 1000, duration);
      }
    };

    const observer = new PerformanceObserver(list => record(list.getEntries()));
    observer.observe({ type: 'longtask' });
    client.on('close', () => observer.disconnect());
    return () => {
      try {
        record(observer.takeRecords());
      } catch (error) {
        debug.warn(`[${INTEGRATION_NAME}] Failed to read pending long tasks.`, error);
      }
    };
  } catch (error) {
    debug.warn(`[${INTEGRATION_NAME}] Failed to observe long tasks, the SDK uses a timer instead.`, error);
    return undefined;
  }
};
