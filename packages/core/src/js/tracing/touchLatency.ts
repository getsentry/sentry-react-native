import type { Client, Span, SpanTimeInput } from '@sentry/core';

import { debug, SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN, setMeasurement, spanToJSON, startInactiveSpan } from '@sentry/core';

import type { ReactNativeClient } from '../client';

import { isFabricEnabled, isWeb } from '../utils/environment';
import { observePerformanceEntries, supportsEntryTypes } from '../utils/performanceObserver';
import { UI_ACTION_TOUCH, UI_INTERACTION_TOUCH } from './ops';
import { SPAN_ORIGIN_AUTO_UI_EVENT_TIMING } from './origin';
import { BEFORE_IDLE_SPAN_END_HOOK } from './utils';

const LOG_PREFIX = 'TouchLatency';
const TOUCH_START = 'touchstart';
/** The lowest threshold that React Native accepts. With the default of 104 ms, most taps have no entry. */
const DURATION_THRESHOLD_MS = 16;
const MAX_BUFFERED_ENTRIES = 50;
/** Covers the rounding of the conversion to the SDK clock. */
const MATCH_MARGIN_SECONDS = 0.001;

interface TouchEntry {
  /** In seconds, on the SDK clock. */
  startTimestamp: number;
  /** In seconds, on the SDK clock. */
  processingStart: number;
  /** In seconds, on the SDK clock. */
  processingEnd: number;
  durationMs: number;
}

/**
 * Adds the latency of the touch to the `ui.action.touch` transactions that `TouchEventBoundary` starts.
 *
 * React Native 0.82 and newer report the `touchstart` events through the Event Timing API on the New Architecture.
 * `TouchEventBoundary` starts the transaction in its `touchstart` handler, so the transaction gets the entry
 * whose processing time contains its start. The transaction then starts at the touch, gets the measurements
 * `touch_input_delay`, `touch_processing_time` and `touch_duration`, and gets a child span from the touch
 * to the next UI update. A transaction without an entry does not change.
 */
export function observeTouchLatency(client: Client): void {
  if (isWeb() || !isFabricEnabled() || !supportsEntryTypes(['event'])) {
    debug.log(`[${LOG_PREFIX}] Touch latency is not supported in this environment.`);
    return;
  }

  const entries: TouchEntry[] = [];

  const readPending = observePerformanceEntries(
    client,
    LOG_PREFIX,
    ['event'],
    observed => {
      for (const { name, startTimestamp, durationMs, processingStart, processingEnd } of observed) {
        if (name === TOUCH_START && processingStart !== undefined && processingEnd !== undefined) {
          entries.push({ startTimestamp, processingStart, processingEnd, durationMs });
        }
      }
      if (entries.length > MAX_BUFFERED_ENTRIES) {
        entries.splice(0, entries.length - MAX_BUFFERED_ENTRIES);
      }
    },
    { durationThreshold: DURATION_THRESHOLD_MS },
  );
  if (!readPending) {
    return;
  }

  (client as ReactNativeClient).on(BEFORE_IDLE_SPAN_END_HOOK, (idleSpan: Span) => {
    const { op, start_timestamp: spanStart } = spanToJSON(idleSpan);
    if (op !== UI_ACTION_TOUCH || !idleSpan.isRecording()) {
      return;
    }
    readPending();

    const index = entries.findIndex(
      entry =>
        entry.processingStart - MATCH_MARGIN_SECONDS <= spanStart &&
        spanStart <= entry.processingEnd + MATCH_MARGIN_SECONDS,
    );
    const entry = entries[index];
    if (!entry) {
      return;
    }
    entries.splice(index, 1);

    try {
      addTouchLatency(idleSpan, entry);
    } catch (error) {
      debug.warn(`[${LOG_PREFIX}] Failed to add the touch latency to the transaction.`, error);
    }
  });
}

function addTouchLatency(span: Span, entry: TouchEntry): void {
  const { startTimestamp, processingStart, processingEnd, durationMs } = entry;

  (span as Span & { updateStartTime?: (time: SpanTimeInput) => void }).updateStartTime?.(startTimestamp);

  setMeasurement('touch_input_delay', (processingStart - startTimestamp) * 1000, 'millisecond', span);
  setMeasurement('touch_processing_time', (processingEnd - processingStart) * 1000, 'millisecond', span);
  setMeasurement('touch_duration', durationMs, 'millisecond', span);

  startInactiveSpan({
    parentSpan: span,
    name: TOUCH_START,
    op: UI_INTERACTION_TOUCH,
    startTime: startTimestamp,
    attributes: { [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: SPAN_ORIGIN_AUTO_UI_EVENT_TIMING },
  }).end(startTimestamp + durationMs / 1000);
}
