import type { Client, Event, Span } from '@sentry/core';

import {
  debug,
  SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN,
  spanToJSON,
  startInactiveSpan,
  stringMatchesSomePattern,
} from '@sentry/core';

import type { ReactNativeClient } from '../client';

import { observePerformanceEntries, supportsEntryTypes } from '../utils/performanceObserver';
import { SPAN_ORIGIN_AUTO_UI_PERFORMANCE_API } from './origin';
import { createSpanJSON } from './utils';

const LOG_PREFIX = 'ReactNativeTracing';
const ENTRY_TYPES = ['mark', 'measure'];
/** Caps the memory of the entries kept for transactions that have not ended yet. */
const MAX_BUFFERED_ENTRIES = 1000;
/** React dev and profiling builds measure each component render with a name that starts with a zero-width space. */
const REACT_COMPONENT_MEASURE_PREFIX = '\u200b';

interface UserTimingEntry {
  name: string;
  op: string;
  /** In seconds, on the SDK clock. */
  startTimestamp: number;
  /** In seconds, on the SDK clock. */
  endTimestamp: number;
  /** The span ids of the idle transactions that already have this entry as a child span. */
  addedTo?: string[];
}

/**
 * Observes the `performance.mark()` and `performance.measure()` entries and adds the entries that overlap
 * a transaction as `mark` and `measure` child spans.
 *
 * An idle transaction gets the spans before it ends, so an entry in its idle time moves its trimmed end,
 * as in `@sentry/browser`. Other transactions get them when the returned function processes their event.
 * Returns `undefined` when the environment does not report these entries.
 */
export function observePerformanceApiSpans(
  client: Client,
  ignorePerformanceApiSpans: Array<string | RegExp>,
): ((event: Event) => void) | undefined {
  if (!supportsEntryTypes(ENTRY_TYPES)) {
    debug.log(`[${LOG_PREFIX}] Performance API spans are not supported in this environment.`);
    return undefined;
  }

  const entries: UserTimingEntry[] = [];
  const readPending = observePerformanceEntries(client, LOG_PREFIX, ENTRY_TYPES, observed => {
    for (const { name, entryType, startTimestamp, durationMs } of observed) {
      if (
        !name ||
        name.startsWith(REACT_COMPONENT_MEASURE_PREFIX) ||
        stringMatchesSomePattern(name, ignorePerformanceApiSpans)
      ) {
        continue;
      }
      entries.push({ name, op: entryType, startTimestamp, endTimestamp: startTimestamp + durationMs / 1000 });
    }
    if (entries.length > MAX_BUFFERED_ENTRIES) {
      entries.splice(0, entries.length - MAX_BUFFERED_ENTRIES);
    }
  });
  if (!readPending) {
    return undefined;
  }

  (client as ReactNativeClient).on('beforeIdleSpanEnd', (idleSpan: Span) => {
    if (!idleSpan.isRecording()) {
      return;
    }
    readPending();
    const spanId = idleSpan.spanContext().spanId;
    const idleSpanStart = spanToJSON(idleSpan).start_timestamp;
    for (const entry of entries) {
      if (entry.endTimestamp >= idleSpanStart) {
        startInactiveSpan({
          parentSpan: idleSpan,
          name: entry.name,
          op: entry.op,
          startTime: entry.startTimestamp,
          attributes: { [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: SPAN_ORIGIN_AUTO_UI_PERFORMANCE_API },
        }).end(entry.endTimestamp);
        entry.addedTo = [...(entry.addedTo ?? []), spanId];
      }
    }
  });

  return (event: Event): void => {
    readPending();

    const { start_timestamp: transactionStart, timestamp: transactionEnd } = event;
    const trace = event.contexts?.trace;
    if (transactionStart === undefined || transactionEnd === undefined || !trace) {
      return;
    }

    for (const { name, op, startTimestamp, endTimestamp, addedTo } of entries) {
      if (startTimestamp <= transactionEnd && endTimestamp >= transactionStart && !addedTo?.includes(trace.span_id)) {
        event.spans = event.spans ?? [];
        event.spans.push(
          createSpanJSON({
            op,
            description: name,
            origin: SPAN_ORIGIN_AUTO_UI_PERFORMANCE_API,
            start_timestamp: startTimestamp,
            timestamp: endTimestamp,
            trace_id: trace.trace_id,
            parent_span_id: trace.span_id,
          }),
        );
      }
    }
  };
}
