import type { Event, Integration, SpanJSON } from '@sentry/core';

import { debug } from '@sentry/core';

import { wallClockToSpanClockSeconds } from '../../utils/performanceclock';
import { NATIVE } from '../../wrapper';
import { UI_LOAD_FULL_DISPLAY, UI_LOAD_INITIAL_DISPLAY } from '../ops';
import { SPAN_ORIGIN_AUTO_UI_TIME_TO_DISPLAY, SPAN_ORIGIN_MANUAL_UI_TIME_TO_DISPLAY } from '../origin';
import { getReactNavigationIntegration } from '../reactnavigation';
import { SEMANTIC_ATTRIBUTE_ROUTE_HAS_BEEN_SEEN } from '../semanticAttributes';
import { SPAN_THREAD_NAME, SPAN_THREAD_NAME_JAVASCRIPT } from '../span';
import { _popImperativeTtfdTimestamp } from '../timetodisplay';
import { clearSpan as clearTimeToDisplayCoordinatorSpan } from '../timeToDisplayCoordinator';
import { getTimeToInitialDisplayFallback } from '../timeToDisplayFallback';
import { addMeasurement, createSpanJSON } from '../utils';

export const INTEGRATION_NAME = 'TimeToDisplay';

const TIME_TO_DISPLAY_TIMEOUT_MS = 30_000;
const isDeadlineExceeded = (durationMs: number): boolean => durationMs > TIME_TO_DISPLAY_TIMEOUT_MS;

export const timeToDisplayIntegration = (): Integration => {
  let enableTimeToInitialDisplayForPreloadedRoutes = false;

  return {
    name: INTEGRATION_NAME,
    afterAllSetup(client) {
      enableTimeToInitialDisplayForPreloadedRoutes =
        getReactNavigationIntegration(client)?.options.enableTimeToInitialDisplayForPreloadedRoutes ?? false;
    },
    // oxlint-disable-next-line eslint(complexity)
    processEvent: async event => {
      if (event.type !== 'transaction') {
        // TimeToDisplay data is only relevant for transactions
        return event;
      }

      const rootSpanId = event.contexts?.trace?.span_id;
      if (!rootSpanId) {
        debug.warn(`[${INTEGRATION_NAME}] No root span id found in transaction.`);
        return event;
      }

      // `trace_id` is a required field of a transaction's trace context and is
      // always present here alongside `rootSpanId`. Read it (instead of early
      // returning) so the TTID/TTFD spans inherit the transaction's trace and
      // nest correctly, and so we never skip the coordinator cleanup at the end
      // of `processEvent`. If it were ever absent, `createSpanJSON` keeps its
      // existing behavior of generating one.
      const traceId = event.contexts?.trace?.trace_id;

      const transactionStartTimestampSeconds = event.start_timestamp;
      if (!transactionStartTimestampSeconds) {
        // This should never happen
        debug.warn(`[${INTEGRATION_NAME}] No transaction start timestamp found in transaction.`);
        return event;
      }

      event.spans = event.spans || [];

      const ttidSpan = await addTimeToInitialDisplay({
        event,
        rootSpanId,
        traceId,
        transactionStartTimestampSeconds,
        enableTimeToInitialDisplayForPreloadedRoutes,
      });
      const ttfdSpan = await addTimeToFullDisplay({
        event,
        rootSpanId,
        traceId,
        transactionStartTimestampSeconds,
        ttidSpan,
      });

      const ttidDurationMs =
        ttidSpan?.start_timestamp && ttidSpan?.timestamp
          ? (ttidSpan.timestamp - ttidSpan.start_timestamp) * 1000
          : undefined;
      const ttidDeadlineExceeded = ttidDurationMs !== undefined && isDeadlineExceeded(ttidDurationMs);

      if (ttidDurationMs !== undefined && !ttidDeadlineExceeded) {
        addMeasurement(event, 'time_to_initial_display', {
          value: ttidDurationMs,
          unit: 'millisecond',
        });
      }

      const ttfdDurationMs =
        ttfdSpan?.start_timestamp && ttfdSpan?.timestamp
          ? (ttfdSpan.timestamp - ttfdSpan.start_timestamp) * 1000
          : undefined;
      const ttfdDeadlineExceeded = ttfdDurationMs !== undefined && isDeadlineExceeded(ttfdDurationMs);

      if (ttfdDurationMs !== undefined) {
        if (ttfdDeadlineExceeded) {
          const ttidMeasurement = event.measurements?.['time_to_initial_display'];
          if (ttidMeasurement) {
            addMeasurement(event, 'time_to_full_display', ttidMeasurement);
          }
        } else {
          addMeasurement(event, 'time_to_full_display', {
            value: ttfdDurationMs,
            unit: 'millisecond',
          });
        }
      }

      const newTransactionEndTimestampSeconds = Math.max(
        !ttidDeadlineExceeded && ttidSpan?.timestamp ? ttidSpan.timestamp : -1,
        !ttfdDeadlineExceeded && ttfdSpan?.timestamp ? ttfdSpan.timestamp : -1,
        event.timestamp ?? -1,
      );
      if (newTransactionEndTimestampSeconds !== -1) {
        event.timestamp = newTransactionEndTimestampSeconds;
      }

      // Deadline-exceeded TTID/TTFD spans deliberately do NOT extend the
      // transaction end above (that would inflate its duration by up to the 30s
      // deadline). Without a guard this leaves a child span ending after the
      // transaction end — an out-of-bounds span that Relay rejects as
      // `invalid_transaction`, dropping the whole transaction and any attached
      // profile (#6597). Clamp such spans to the transaction end so they always
      // stay within the transaction bounds.
      const transactionEndTimestampSeconds = event.timestamp;
      if (transactionEndTimestampSeconds !== undefined) {
        for (const span of [ttidSpan, ttfdSpan]) {
          if (span?.timestamp !== undefined && span.timestamp > transactionEndTimestampSeconds) {
            debug.warn(
              `[${INTEGRATION_NAME}] Clamping ${span.op} span end (${span.timestamp}) to the transaction end ` +
                `(${transactionEndTimestampSeconds}) to keep it within the transaction bounds.`,
            );
            span.timestamp = transactionEndTimestampSeconds;
          }
        }
      }

      clearTimeToDisplayCoordinatorSpan(rootSpanId);

      return event;
    },
  };
};

async function addTimeToInitialDisplay({
  event,
  rootSpanId,
  traceId,
  transactionStartTimestampSeconds,
  enableTimeToInitialDisplayForPreloadedRoutes,
}: {
  event: Event;
  rootSpanId: string;
  traceId: string | undefined;
  transactionStartTimestampSeconds: number;
  enableTimeToInitialDisplayForPreloadedRoutes: boolean;
}): Promise<SpanJSON | undefined> {
  const ttidEndTimestampSeconds = await popNativeTimeToDisplaySeconds(`ttid-${rootSpanId}`);

  event.spans = event.spans || [];

  let ttidSpan: SpanJSON | undefined = event.spans?.find(span => span.op === UI_LOAD_INITIAL_DISPLAY);

  if (ttidSpan && (ttidSpan.status === undefined || ttidSpan.status === 'ok') && !ttidEndTimestampSeconds) {
    debug.log(`[${INTEGRATION_NAME}] Ttid span already exists and is ok.`, ttidSpan);
    return ttidSpan;
  }

  if (!ttidEndTimestampSeconds) {
    debug.log(`[${INTEGRATION_NAME}] No manual ttid end timestamp found for span ${rootSpanId}.`);
    return addAutomaticTimeToInitialDisplay({
      event,
      rootSpanId,
      traceId,
      transactionStartTimestampSeconds,
      enableTimeToInitialDisplayForPreloadedRoutes,
    });
  }

  const manualDurationMs = (ttidEndTimestampSeconds - transactionStartTimestampSeconds) * 1000;
  const manualStatus = isDeadlineExceeded(manualDurationMs) ? 'deadline_exceeded' : 'ok';

  if (ttidSpan) {
    ttidSpan.status = manualStatus;
    ttidSpan.timestamp = ttidEndTimestampSeconds;
    debug.log(`[${INTEGRATION_NAME}] Updated existing ttid span.`, ttidSpan);
    return ttidSpan;
  }

  ttidSpan = createSpanJSON({
    status: manualStatus,
    op: UI_LOAD_INITIAL_DISPLAY,
    description: 'Time To Initial Display',
    start_timestamp: transactionStartTimestampSeconds,
    timestamp: ttidEndTimestampSeconds,
    origin: SPAN_ORIGIN_MANUAL_UI_TIME_TO_DISPLAY,
    parent_span_id: rootSpanId,
    trace_id: traceId,
    data: {
      [SPAN_THREAD_NAME]: SPAN_THREAD_NAME_JAVASCRIPT,
    },
  });
  debug.log(`[${INTEGRATION_NAME}] Added ttid span to transaction.`, ttidSpan);
  event.spans.push(ttidSpan);
  return ttidSpan;
}

async function addAutomaticTimeToInitialDisplay({
  event,
  rootSpanId,
  traceId,
  transactionStartTimestampSeconds,
  enableTimeToInitialDisplayForPreloadedRoutes,
}: {
  event: Event;
  rootSpanId: string;
  traceId: string | undefined;
  transactionStartTimestampSeconds: number;
  enableTimeToInitialDisplayForPreloadedRoutes: boolean;
}): Promise<SpanJSON | undefined> {
  const ttidNativeTimestampSeconds = await NATIVE.popTimeToDisplayFor(`ttid-navigation-${rootSpanId}`);
  const ttidFallbackTimestampSeconds = await getTimeToInitialDisplayFallback(rootSpanId);

  const hasBeenSeen = event.contexts?.trace?.data?.[SEMANTIC_ATTRIBUTE_ROUTE_HAS_BEEN_SEEN];
  if (hasBeenSeen && !enableTimeToInitialDisplayForPreloadedRoutes) {
    debug.log(
      `[${INTEGRATION_NAME}] Route has been seen and time to initial display is disabled for preloaded routes.`,
    );
    return undefined;
  }

  const ttidWallClockSeconds = ttidNativeTimestampSeconds ?? ttidFallbackTimestampSeconds;
  if (!ttidWallClockSeconds) {
    debug.log(`[${INTEGRATION_NAME}] No automatic ttid end timestamp found for span ${rootSpanId}.`);
    return undefined;
  }
  const ttidTimestampSeconds = wallClockToSpanClockSeconds(ttidWallClockSeconds);

  const viewNames = event.contexts?.app?.view_names;
  const screenName = Array.isArray(viewNames) ? viewNames[0] : viewNames;

  const durationMs = (ttidTimestampSeconds - transactionStartTimestampSeconds) * 1000;
  const ttidSpan = createSpanJSON({
    status: isDeadlineExceeded(durationMs) ? 'deadline_exceeded' : 'ok',
    op: UI_LOAD_INITIAL_DISPLAY,
    description: screenName ? `${screenName} initial display` : 'Time To Initial Display',
    start_timestamp: transactionStartTimestampSeconds,
    timestamp: ttidTimestampSeconds,
    origin: SPAN_ORIGIN_AUTO_UI_TIME_TO_DISPLAY,
    parent_span_id: rootSpanId,
    trace_id: traceId,
    data: {
      [SPAN_THREAD_NAME]: SPAN_THREAD_NAME_JAVASCRIPT,
    },
  });
  event.spans = event.spans ?? [];
  event.spans.push(ttidSpan);
  return ttidSpan;
}

async function addTimeToFullDisplay({
  event,
  rootSpanId,
  traceId,
  transactionStartTimestampSeconds,
  ttidSpan,
}: {
  event: Event;
  rootSpanId: string;
  traceId: string | undefined;
  transactionStartTimestampSeconds: number;
  ttidSpan: SpanJSON | undefined;
}): Promise<SpanJSON | undefined> {
  const nativeTtfdTimestamp = await popNativeTimeToDisplaySeconds(`ttfd-${rootSpanId}`);
  const imperativeTtfdTimestamp = _popImperativeTtfdTimestamp(rootSpanId);
  const ttfdEndTimestampSeconds = nativeTtfdTimestamp ?? imperativeTtfdTimestamp;

  if (!ttidSpan) {
    return undefined;
  }

  event.spans = event.spans || [];

  let ttfdSpan = event.spans?.find(span => span.op === UI_LOAD_FULL_DISPLAY);

  if (ttfdSpan && (ttfdSpan.status === undefined || ttfdSpan.status === 'ok') && !ttfdEndTimestampSeconds) {
    debug.log(`[${INTEGRATION_NAME}] Ttfd span already exists and is ok.`, ttfdSpan);
    return ttfdSpan;
  }

  if (!ttfdEndTimestampSeconds) {
    return undefined;
  }

  let ttfdAdjustedEndTimestampSeconds = ttfdEndTimestampSeconds;
  const ttfdIsBeforeTtid = ttidSpan.timestamp && ttfdEndTimestampSeconds < ttidSpan.timestamp;
  if (ttfdIsBeforeTtid && ttidSpan.timestamp) {
    ttfdAdjustedEndTimestampSeconds = ttidSpan.timestamp;
  }

  const durationMs = (ttfdAdjustedEndTimestampSeconds - transactionStartTimestampSeconds) * 1000;

  const ttfdStatus = isDeadlineExceeded(durationMs) ? 'deadline_exceeded' : 'ok';

  if (ttfdSpan) {
    ttfdSpan.status = ttfdStatus;
    ttfdSpan.timestamp = ttfdAdjustedEndTimestampSeconds;
    debug.log(`[${INTEGRATION_NAME}] Updated existing ttfd span.`, ttfdSpan);
    return ttfdSpan;
  }

  ttfdSpan = createSpanJSON({
    status: ttfdStatus,
    op: UI_LOAD_FULL_DISPLAY,
    description: 'Time To Full Display',
    start_timestamp: transactionStartTimestampSeconds,
    timestamp: ttfdAdjustedEndTimestampSeconds,
    origin: SPAN_ORIGIN_MANUAL_UI_TIME_TO_DISPLAY,
    parent_span_id: rootSpanId,
    trace_id: traceId,
    data: {
      [SPAN_THREAD_NAME]: SPAN_THREAD_NAME_JAVASCRIPT,
    },
  });
  debug.log(`[${INTEGRATION_NAME}] Added ttfd span to transaction.`, ttfdSpan);
  event.spans.push(ttfdSpan);
  return ttfdSpan;
}

async function popNativeTimeToDisplaySeconds(key: string): Promise<number | undefined> {
  const wallClockSeconds = await NATIVE.popTimeToDisplayFor(key);
  return wallClockSeconds ? wallClockToSpanClockSeconds(wallClockSeconds) : undefined;
}
