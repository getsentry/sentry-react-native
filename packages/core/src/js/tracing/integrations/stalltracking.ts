import type { Client, Event, Integration, Span } from '@sentry/core';
import type { AppStateStatus } from 'react-native';

import { debug, spanIsSampled, spanToJSON, timestampInSeconds } from '@sentry/core';
import { AppState } from 'react-native';

import type { ReactNativeClient } from '../../client';
import type { ReactNativeClientOptions } from '../../options';

import { STALL_COUNT, STALL_LONGEST_TIME, STALL_TOTAL_TIME } from '../../measurements';
import { observePerformanceEntries, supportsLongTasks } from '../../utils/performanceObserver';
import { isRootSpan } from '../../utils/span';
import { recordForegroundHistory } from '../../utils/stateHistory';
import { setSpanMeasurement } from '../utils';
import { INTEGRATION_NAME as APP_START_INTEGRATION_NAME } from './appStart';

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
 * Only the part of a stall inside the transaction counts toward its measurements. When the app start integration
 * moves the start of a transaction back to the process start, the stalls before the first root span count too.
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
  /**
   * Until the app start integration attaches the app start, the stalls from the process start are kept, and each
   * ended root span keeps its stalls by span id. App start can attach to a later transaction than the first one,
   * for example when the first one is discarded.
   */
  let isAppStartPending = true;
  const appStartCandidates = new Map<string, Stall[]>();

  const recordStall = (startTimestamp: number, durationMs: number): void => {
    if (durationMs < minimumStallThresholdMs || (rootSpans.length === 0 && !isAppStartPending)) {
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
    if (supportsLongTasks()) {
      // The timer pauses in the background, so the long tasks that start there do not count either.
      const inForegroundAt = recordForegroundHistory(client);
      takeLongTasks = observePerformanceEntries(client, INTEGRATION_NAME, ['longtask'], longTasks => {
        for (const { startTimestamp, durationMs } of longTasks) {
          if (inForegroundAt(startTimestamp) !== false) {
            recordStall(startTimestamp, durationMs);
          }
        }
      });
    }
    if (!takeLongTasks && AppState?.isAvailable) {
      AppState.addEventListener('change', state.backgroundEventListener);
    }

    client.on('spanStart', _onSpanStart);
    client.on('spanEnd', _onSpanEnd);
    (client as ReactNativeClient).on('appStartAttached', _onAppStartAttached);
  };

  const afterAllSetup = (client: Client): void => {
    const { enableAppStartTracking } = client.getOptions() as ReactNativeClientOptions;
    if (!enableAppStartTracking || !client.getIntegrationByName(APP_START_INTEGRATION_NAME)) {
      isAppStartPending = false;
    }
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
    const { count, total, longest } = measureStalls(stalls, startTimestamp, endTimestamp);

    if (isAppStartPending) {
      appStartCandidates.set(
        rootSpan.spanContext().spanId,
        stalls.filter(stall => stall.startTimestamp < endTimestamp),
      );
      if (appStartCandidates.size > MAX_RUNNING_TRANSACTIONS) {
        appStartCandidates.delete(appStartCandidates.keys().next().value as string);
      }
    }

    _removeUnusedStalls();

    setSpanMeasurement(rootSpan, STALL_COUNT, count, 'none');
    setSpanMeasurement(rootSpan, STALL_TOTAL_TIME, total, 'millisecond');
    setSpanMeasurement(rootSpan, STALL_LONGEST_TIME, longest, 'millisecond');
  };

  /**
   * The app start integration moves the start of the first transaction back to the process start after the span
   * ends, so the measurements are calculated again for the final interval of the transaction event.
   */
  const _onAppStartAttached = (event: Event): void => {
    const spanId = event.contexts?.trace?.span_id;
    const candidateStalls = spanId !== undefined ? appStartCandidates.get(spanId) : undefined;
    isAppStartPending = false;
    appStartCandidates.clear();
    _removeUnusedStalls();

    const { start_timestamp: startTimestamp, timestamp: endTimestamp } = event;
    if (
      !candidateStalls ||
      !event.measurements?.[STALL_COUNT] ||
      startTimestamp === undefined ||
      endTimestamp === undefined
    ) {
      return;
    }

    const { count, total, longest } = measureStalls(candidateStalls, startTimestamp, endTimestamp);
    event.measurements[STALL_COUNT] = { value: count, unit: 'none' };
    event.measurements[STALL_TOTAL_TIME] = { value: total, unit: 'millisecond' };
    event.measurements[STALL_LONGEST_TIME] = { value: longest, unit: 'millisecond' };
  };

  const _removeUnusedStalls = (): void => {
    if (rootSpans.length === 0) {
      _stopTracking();
    }
    if (isAppStartPending) {
      return;
    }
    if (rootSpans.length === 0) {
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
    afterAllSetup,

    /** For testing only @private */
    _internalState: state,
  } as Integration;
};

const stallEnd = (stall: Stall): number => stall.startTimestamp + stall.durationMs / 1000;

/** Measures the parts of the stalls inside the interval. */
const measureStalls = (
  stalls: Stall[],
  startTimestamp: number,
  endTimestamp: number,
): { count: number; total: number; longest: number } => {
  let count = 0;
  let total = 0;
  let longest = 0;
  for (const stall of stalls) {
    if (stall.startTimestamp < endTimestamp && stallEnd(stall) > startTimestamp) {
      const stallTime =
        stall.durationMs -
        Math.max(0, startTimestamp - stall.startTimestamp) * 1000 -
        Math.max(0, stallEnd(stall) - endTimestamp) * 1000;
      count += 1;
      total += stallTime;
      longest = Math.max(longest, stallTime);
    }
  }
  return { count, total, longest };
};
