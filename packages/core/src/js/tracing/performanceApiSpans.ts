import type { Client, Event, Span } from '@sentry/core';

import {
  debug,
  fill,
  getOriginalFunction,
  getSpanDescendants,
  SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN,
  spanToJSON,
  startInactiveSpan,
  stringMatchesSomePattern,
} from '@sentry/core';

import type { ReactNativeClient } from '../client';

import { observePerformanceEntries, supportsEntryTypes } from '../utils/performanceObserver';
import { RN_GLOBAL_OBJ } from '../utils/worldwide';
import { SPAN_ORIGIN_AUTO_UI_PERFORMANCE_API } from './origin';
import { BEFORE_IDLE_SPAN_END_HOOK, createSpanJSON } from './utils';

const LOG_PREFIX = 'ReactNativeTracing';
const ENTRY_TYPES = ['mark', 'measure'];
/** Caps the memory of the entries kept for transactions that have not ended yet. */
const MAX_BUFFERED_ENTRIES = 1000;
/** Caps the memory of the idle spans that got their entries before they ended. A dropped transaction stays here. */
const MAX_HANDLED_IDLE_SPANS = 50;

const devToolsMeasureListeners = new Set<(name: string) => void>();

interface UserTimingEntry {
  name: string;
  op: string;
  /** In seconds, on the SDK clock. */
  startTimestamp: number;
  /** In seconds, on the SDK clock. */
  endTimestamp: number;
}

/**
 * Checks if the span is a `mark` or `measure` span of the Performance API.
 */
export function isPerformanceApiSpan(span: Span): boolean {
  return spanToJSON(span).origin === SPAN_ORIGIN_AUTO_UI_PERFORMANCE_API;
}

/**
 * Observes the `performance.mark()` and `performance.measure()` entries and adds the entries that overlap
 * a transaction as `mark` and `measure` child spans.
 *
 * An idle transaction gets the spans before it ends, so an entry in its own idle time moves its trimmed end,
 * as in `@sentry/browser`. Other transactions get them when the returned function processes their event.
 * Returns `undefined` when the environment does not report these entries.
 */
export function observePerformanceApiSpans(
  client: Client,
  {
    ignorePerformanceApiSpans,
    idleTimeoutMs,
  }: {
    ignorePerformanceApiSpans: Array<string | RegExp>;
    idleTimeoutMs: number;
  },
): ((event: Event) => void) | undefined {
  if (!supportsEntryTypes(ENTRY_TYPES)) {
    debug.log(`[${LOG_PREFIX}] Performance API spans are not supported in this environment.`);
    return undefined;
  }

  const entries: UserTimingEntry[] = [];
  const devToolsMeasures = new Map<string, number>();
  const handledIdleSpanIds = new Set<string>();

  const readPending = observePerformanceEntries(client, LOG_PREFIX, ENTRY_TYPES, observed => {
    for (const { name, entryType, startTimestamp, durationMs } of observed) {
      const devToolsCount = entryType === 'measure' ? devToolsMeasures.get(name) : undefined;
      if (devToolsCount) {
        // React Native delivers the entries in the order of the calls, so this is the entry of the DevTools measure.
        if (devToolsCount > 1) {
          devToolsMeasures.set(name, devToolsCount - 1);
        } else {
          devToolsMeasures.delete(name);
        }
        continue;
      }
      if (!name || stringMatchesSomePattern(name, ignorePerformanceApiSpans)) {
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

  if (wrapMeasure()) {
    const countDevToolsMeasure = (name: string): void => {
      devToolsMeasures.set(name, (devToolsMeasures.get(name) ?? 0) + 1);
    };
    devToolsMeasureListeners.add(countDevToolsMeasure);
    client.on('close', () => {
      devToolsMeasureListeners.delete(countDevToolsMeasure);
      if (devToolsMeasureListeners.size === 0) {
        unwrapMeasure();
      }
    });
  }

  (client as ReactNativeClient).on(BEFORE_IDLE_SPAN_END_HOOK, (idleSpan: Span) => {
    if (!idleSpan.isRecording()) {
      return;
    }
    readPending();
    handledIdleSpanIds.add(idleSpan.spanContext().spanId);
    if (handledIdleSpanIds.size > MAX_HANDLED_IDLE_SPANS) {
      handledIdleSpanIds.delete(handledIdleSpanIds.values().next().value as string);
    }
    const idleSpanStart = spanToJSON(idleSpan).start_timestamp;
    // Each span end restarts the idle timeout of every open idle span, so an earlier screen can still be open.
    // Only the entries up to the idle timeout after its own last child belong to this span.
    const idleWindowEnd = lastChildEnd(idleSpan) + idleTimeoutMs / 1000;
    for (const entry of entries) {
      if (entry.endTimestamp >= idleSpanStart && entry.endTimestamp <= idleWindowEnd) {
        startInactiveSpan({
          parentSpan: idleSpan,
          name: entry.name,
          op: entry.op,
          startTime: entry.startTimestamp,
          attributes: { [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: SPAN_ORIGIN_AUTO_UI_PERFORMANCE_API },
        }).end(entry.endTimestamp);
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
    // An idle transaction got its entries before it ended, and the entries it skipped belong to another span.
    if (handledIdleSpanIds.delete(trace.span_id)) {
      return;
    }

    for (const { name, op, startTimestamp, endTimestamp } of entries) {
      if (startTimestamp <= transactionEnd && endTimestamp >= transactionStart) {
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

/**
 * Returns the latest end of the finished children of the span that are not Performance API spans,
 * or the start of the span when it has none.
 */
function lastChildEnd(span: Span): number {
  let latest = spanToJSON(span).start_timestamp;
  for (const child of getSpanDescendants(span)) {
    const { timestamp } = spanToJSON(child);
    if (child !== span && timestamp !== undefined && !isPerformanceApiSpan(child)) {
      latest = Math.max(latest, timestamp);
    }
  }
  return latest;
}

/**
 * React and other libraries measure for the Performance panel of DevTools with `detail.devtools`, for example
 * React measures each component render and update in dev and profiling builds. These are not timings of the app.
 * React Native does not pass `detail` to observers, so the wrapper of `performance.measure()` reports the names
 * of these measures, and the observers skip the next entry with each name.
 *
 * Returns `false` when the SDK cannot wrap `performance.measure()`.
 */
function wrapMeasure(): boolean {
  const { performance } = RN_GLOBAL_OBJ;
  if (!performance?.measure) {
    return false;
  }
  if (getOriginalFunction(performance.measure)) {
    return true;
  }

  try {
    fill(performance, 'measure', (original: (...args: unknown[]) => unknown) => {
      return function (this: unknown, ...args: unknown[]): unknown {
        const result = original.apply(this, args);
        const options = args[1] as { detail?: { devtools?: unknown } } | null | undefined;
        if (typeof options === 'object' && options?.detail?.devtools) {
          const name = String(args[0]);
          devToolsMeasureListeners.forEach(listener => listener(name));
        }
        return result;
      };
    });
    // `fill` logs instead of throwing when it cannot replace the method.
    return !!getOriginalFunction(performance.measure);
  } catch (error) {
    debug.warn(`[${LOG_PREFIX}] Failed to wrap performance.measure(), the spans include the DevTools measures.`, error);
    return false;
  }
}

/**
 * Puts back the original `performance.measure()` if the SDK wrapper is still in place.
 */
function unwrapMeasure(): void {
  const { performance } = RN_GLOBAL_OBJ;
  try {
    const original = performance?.measure && getOriginalFunction(performance.measure);
    if (performance && original) {
      performance.measure = original as typeof performance.measure;
    }
  } catch (error) {
    debug.warn(`[${LOG_PREFIX}] Failed to unwrap performance.measure().`, error);
  }
}
