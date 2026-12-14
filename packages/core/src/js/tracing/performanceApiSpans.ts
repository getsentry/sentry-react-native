import type { Client, Event, Span } from '@sentry/core';

import {
  debug,
  SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN,
  spanToJSON,
  startInactiveSpan,
  stringMatchesSomePattern,
  timestampInSeconds,
} from '@sentry/core';

import type { ReactNativeClient } from '../client';

import { RN_GLOBAL_OBJ } from '../utils/worldwide';
import { SPAN_ORIGIN_AUTO_UI_PERFORMANCE_API } from './origin';
import { createSpanJSON } from './utils';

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
  try {
    // Reading the lazy global loads the RN module, and `supportedEntryTypes` calls into native code.
    const { PerformanceObserver, performance } = RN_GLOBAL_OBJ;
    const supportedEntryTypes = PerformanceObserver?.supportedEntryTypes;
    if (
      !PerformanceObserver ||
      !performance ||
      !supportedEntryTypes?.includes('mark') ||
      !supportedEntryTypes.includes('measure')
    ) {
      debug.log('[ReactNativeTracing] Performance API spans are not supported in this environment.');
      return undefined;
    }

    const entries: UserTimingEntry[] = [];
    const record = (
      list: ReadonlyArray<{ name?: string; entryType?: string; startTime: number; duration: number }>,
    ): void => {
      // Entry times use the `performance.now()` clock, so they are converted relative to now to the SDK clock.
      const nowSeconds = timestampInSeconds();
      const nowMs = performance.now();
      for (const { name, entryType, startTime, duration } of list) {
        if (
          !name ||
          !entryType ||
          name.startsWith(REACT_COMPONENT_MEASURE_PREFIX) ||
          stringMatchesSomePattern(name, ignorePerformanceApiSpans)
        ) {
          continue;
        }
        const startTimestamp = nowSeconds - (nowMs - startTime) / 1000;
        entries.push({ name, op: entryType, startTimestamp, endTimestamp: startTimestamp + duration / 1000 });
      }
      if (entries.length > MAX_BUFFERED_ENTRIES) {
        entries.splice(0, entries.length - MAX_BUFFERED_ENTRIES);
      }
    };

    const observer = new PerformanceObserver(list => record(list.getEntries()));
    observer.observe({ type: 'mark', buffered: true });
    observer.observe({ type: 'measure', buffered: true });
    client.on('close', () => observer.disconnect());

    (client as ReactNativeClient).on('beforeIdleSpanEnd', (idleSpan: Span) => {
      if (!idleSpan.isRecording()) {
        return;
      }
      record(observer.takeRecords());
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
      // React Native delivers entries to the observer with idle priority, often after the transaction ends.
      record(observer.takeRecords());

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
  } catch (error) {
    debug.warn('[ReactNativeTracing] Failed to observe Performance API entries.', error);
    return undefined;
  }
}
