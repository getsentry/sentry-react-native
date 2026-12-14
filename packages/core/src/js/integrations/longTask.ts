/* oxlint-disable eslint(max-lines) */
import type { Client, Event, EventHint, Integration, Span } from '@sentry/core';
import type { AppStateStatus } from 'react-native';

import {
  _INTERNAL_flushMetricsBuffer,
  captureEvent,
  dateTimestampInSeconds,
  debug,
  getActiveSpan,
  getRootSpan,
  getSpanDescendants,
  hasSpansEnabled,
  metrics,
  SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN,
  SEMANTIC_ATTRIBUTE_SENTRY_SEGMENT_NAME,
  spanToJSON,
  startInactiveSpan,
  timestampInSeconds,
  withActiveSpan,
} from '@sentry/core';
import { AppState } from 'react-native';

import type { ReactNativeClient } from '../client';
import type { ReactNativeClientOptions } from '../options';

import { INTEGRATION_NAME as APP_START_INTEGRATION_NAME } from '../tracing/integrations/appStart';
import { getCurrentReactNativeTracingIntegration } from '../tracing/reactnativetracing';
import { defaultIdleOptions, SPAN_THREAD_ID, SPAN_THREAD_NAME, SPAN_THREAD_NAME_JAVASCRIPT } from '../tracing/span';
import { createSpanJSON } from '../tracing/utils';
import { isRootSpan } from '../utils/span';
import { RN_GLOBAL_OBJ } from '../utils/worldwide';

const INTEGRATION_NAME = 'LongTask';

const METRIC_NAME = 'react_native.long_task.duration';
const METRIC_ORIGIN = 'auto.react_native.long_task';
const ATTRIBUTE_ROUTE_ID = 'router.navigation.route.id';
const SPAN_OP = 'ui.long-task';
const SPAN_NAME = 'JS thread blocked';
const SPAN_ORIGIN = 'auto.ui.long_task';
const SPAN_ATTRIBUTES = {
  [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: SPAN_ORIGIN,
  [SPAN_THREAD_NAME]: SPAN_THREAD_NAME_JAVASCRIPT,
};

/** Caps the memory of long tasks kept for transactions that have not ended yet. */
const MAX_BUFFERED_LONG_TASKS = 100;
/** Long tasks that wait for the app start end are reported without the phase after this delay. */
const APP_START_END_DEADLINE_MS = 30_000;
/** Caps the memory of the context history and of the long tasks that wait for the app start end. */
const MAX_HISTORY_LENGTH = 50;
const MAX_EVENTS_PER_LAUNCH = 10;
const EVENT_MESSAGE = 'JS thread blocked';
const EVENT_FINGERPRINT = 'long-task';
/** Marks the event hint of a long task event, so `processEvent` can drop the breadcrumbs after the task. */
const LONG_TASK_EVENT_HINT = '__sentry_long_task__';

/** Options for {@link longTaskIntegration}. */
export interface LongTaskOptions {
  /**
   * The minimum duration in milliseconds of a JS task to report it.
   * React Native reports only tasks of 50 ms or longer, so a lower value has no effect.
   *
   * @default 200
   */
  minDurationMs?: number;
  /**
   * The probability (0.0 to 1.0) that an app launch reports its long tasks.
   * The SDK decides once per SDK init. A launch reports all of its long tasks or none of them.
   * Sentry does not scale the metric counts by this rate.
   *
   * @default 1
   */
  sampleRate?: number;
  /**
   * Adds the long tasks that overlap a transaction as `ui.long-task` child spans. Requires tracing.
   *
   * @default false
   */
  spans?: boolean;
  /**
   * Captures a warning event for each long task of at least this duration in milliseconds.
   * The event has the breadcrumbs up to the end of the task, for example Redux actions, HTTP requests
   * and navigation, and Sentry groups the events by the route at the start of the task.
   * An app launch captures at most 10 of these events. Without this option, the SDK captures no events.
   *
   * The scope keeps only the newest `maxBreadcrumbs` breadcrumbs. React Native can deliver a long task late,
   * so the breadcrumbs added after the task and before the delivery push out the older breadcrumbs.
   *
   * `sampleRate` also applies to these events, so an unsampled app launch captures none.
   * With `enableJsHangTracking`, the SDK also reports a long block as a separate JS hang error.
   */
  captureThresholdMs?: number;
}

interface LongTask {
  /** In seconds, on the SDK clock. */
  startTimestamp: number;
  /** In seconds, on the SDK clock. */
  endTimestamp: number;
}

interface LongTaskMetric {
  /** In seconds, on the SDK clock. */
  startTimestamp: number;
  durationMs: number;
}

interface MetricReporter {
  report(longTask: LongTaskMetric): void;
  /** Reports the waiting long tasks without the app start phase and stops the waiting. */
  stopWaiting(): void;
}

interface Change<T> {
  /** In seconds, on the SDK clock. */
  timestamp: number;
  value: T;
}

interface RootSpanRecord {
  span: Span;
  /** In seconds, on the SDK clock. */
  endTimestamp?: number;
}

/**
 * Reports JS thread long tasks as the `react_native.long_task.duration` distribution metric,
 * independently of tracing. With the `spans` option, it also adds the long tasks that overlap
 * a transaction as `ui.long-task` child spans. When UI profiling runs, Sentry shows the JS profile of each span.
 *
 * Long tasks are reported after they end, so they have no JS stack. For the stack of a long block,
 * use `enableJsHangTracking`.
 *
 * Each metric has the route, the foreground state, the app start phase and the name of the root span
 * at the time the task started.
 *
 * With the `captureThresholdMs` option, it also captures a warning event with the breadcrumbs
 * for each long task that reaches the threshold.
 *
 * Requires React Native 0.82 or newer on the New Architecture.
 * In other environments, the integration does nothing.
 */
export const longTaskIntegration = (options: LongTaskOptions = {}): Integration => {
  const { minDurationMs = 200, sampleRate = 1, spans = false, captureThresholdMs } = options;

  const longTasks: LongTask[] = [];
  let readPendingLongTasks: (() => void) | undefined;
  let metricReporter: MetricReporter | undefined;
  let capturedEvents = 0;

  return {
    name: INTEGRATION_NAME,
    setup(client: Client): void {
      const reportMetrics = client.getOptions().enableMetrics !== false;
      const reportSpans = spans && hasSpansEnabled(client.getOptions());
      const captureEvents = captureThresholdMs !== undefined;
      if (!reportMetrics && !reportSpans && !captureEvents) {
        debug.log(`[${INTEGRATION_NAME}] Metrics, spans and events are disabled, long tasks will not be reported.`);
        return;
      }

      try {
        // Reading the lazy global loads the RN module, and `supportedEntryTypes` calls into native code.
        const { PerformanceObserver, performance } = RN_GLOBAL_OBJ;
        if (!performance || !PerformanceObserver?.supportedEntryTypes?.includes('longtask')) {
          debug.log(`[${INTEGRATION_NAME}] Long tasks are not supported in this environment.`);
          return;
        }

        if (Math.random() >= sampleRate) {
          return;
        }

        const routes: Change<string>[] = [];
        (client as ReactNativeClient).on('currentRouteChange', (routeId: string) => {
          push(routes, { timestamp: timestampInSeconds(), value: routeId });
        });
        const appStates: Change<AppStateStatus>[] = [{ timestamp: -Infinity, value: AppState.currentState }];
        const appStateSubscription = AppState.addEventListener('change', (state: AppStateStatus) => {
          push(appStates, { timestamp: timestampInSeconds(), value: state });
        });
        client.on('close', () => appStateSubscription.remove());

        metricReporter = reportMetrics ? createMetricReporter(client, routes, appStates) : undefined;

        const record = (entries: ReadonlyArray<{ startTime: number; duration: number }>, openRootSpan?: Span): void => {
          // Entry times use the `performance.now()` clock. Converting them relative to now matches the SDK
          // timestamps also when the SDK ignores an unreliable `performance.timeOrigin`.
          const nowSeconds = timestampInSeconds();
          const nowDateSeconds = dateTimestampInSeconds();
          const nowMs = performance.now();

          for (const { startTime, duration } of entries) {
            const startTimestamp = nowSeconds - (nowMs - startTime) / 1000;
            if (
              captureThresholdMs !== undefined &&
              duration >= captureThresholdMs &&
              capturedEvents < MAX_EVENTS_PER_LAUNCH
            ) {
              capturedEvents++;
              // Breadcrumbs use the `Date.now()` clock, which can drift from the SDK clock.
              const endDateTimestamp = nowDateSeconds - (nowMs - startTime - duration) / 1000;
              captureLongTaskEvent({
                route: valueAt(routes, startTimestamp),
                inForeground: inForegroundAt(appStates, startTimestamp),
                durationMs: duration,
                endDateTimestamp,
              });
            }
            if (duration < minDurationMs) {
              continue;
            }
            metricReporter?.report({ startTimestamp, durationMs: duration });
            if (!reportSpans) {
              continue;
            }

            const endTimestamp = startTimestamp + duration / 1000;
            if (
              openRootSpan &&
              endTimestamp > spanToJSON(openRootSpan).start_timestamp &&
              startsInIdleWindow(openRootSpan, startTimestamp)
            ) {
              // A real child span keeps an idle transaction open, so it is not trimmed to its last child.
              startInactiveSpan({
                parentSpan: openRootSpan,
                name: SPAN_NAME,
                op: SPAN_OP,
                startTime: startTimestamp,
                attributes: SPAN_ATTRIBUTES,
              }).end(endTimestamp);
            } else {
              longTasks.push({ startTimestamp, endTimestamp });
            }
          }

          if (longTasks.length > MAX_BUFFERED_LONG_TASKS) {
            longTasks.splice(0, longTasks.length - MAX_BUFFERED_LONG_TASKS);
          }
        };

        const observer = new PerformanceObserver(list => record(list.getEntries(), getOpenRootSpan()));
        observer.observe({ type: 'longtask', buffered: true });
        client.on('close', () => observer.disconnect());

        if (reportSpans) {
          // React Native delivers entries to the observer callback with idle priority, often after the
          // transaction ends, so the transaction reads the entries that are not delivered yet.
          readPendingLongTasks = () => record(observer.takeRecords());
        }
      } catch (error) {
        debug.warn(`[${INTEGRATION_NAME}] Failed to observe long tasks.`, error);
      }
    },
    afterAllSetup(client: Client): void {
      // Only the app start integration reports the app start end, so without it the tasks do not wait.
      const { enableAppStartTracking } = client.getOptions() as ReactNativeClientOptions;
      if (!enableAppStartTracking || !client.getIntegrationByName(APP_START_INTEGRATION_NAME)) {
        metricReporter?.stopWaiting();
      }
    },
    processEvent(event: Event, hint: EventHint): Event {
      if ((hint.data as Record<string, unknown> | undefined)?.[LONG_TASK_EVENT_HINT]) {
        const taskEnd = event.timestamp ?? Infinity;
        event.breadcrumbs = event.breadcrumbs?.filter(
          ({ timestamp }) => timestamp === undefined || timestamp <= taskEnd,
        );
        return event;
      }

      if (!readPendingLongTasks || event.type !== 'transaction') {
        return event;
      }

      try {
        readPendingLongTasks();
      } catch (error) {
        debug.warn(`[${INTEGRATION_NAME}] Failed to read pending long tasks.`, error);
      }

      const { start_timestamp: transactionStart, timestamp: transactionEnd } = event;
      const trace = event.contexts?.trace;
      if (transactionStart === undefined || transactionEnd === undefined || !trace) {
        return event;
      }

      // The transaction runs on the JS thread, so its thread id links the long tasks to the JS thread profile.
      const threadId = trace.data?.[SPAN_THREAD_ID];
      for (const { startTimestamp, endTimestamp } of longTasks) {
        if (startTimestamp < transactionEnd && endTimestamp > transactionStart) {
          event.spans = event.spans ?? [];
          event.spans.push(
            createSpanJSON({
              op: SPAN_OP,
              description: SPAN_NAME,
              origin: SPAN_ORIGIN,
              start_timestamp: startTimestamp,
              timestamp: endTimestamp,
              trace_id: trace.trace_id,
              parent_span_id: trace.span_id,
              data: {
                [SPAN_THREAD_NAME]: SPAN_THREAD_NAME_JAVASCRIPT,
                ...(threadId !== undefined && { [SPAN_THREAD_ID]: threadId }),
              },
            }),
          );
        }
      }

      return event;
    },
  };
};

/**
 * The event is captured when React Native delivers the entry, so its timestamp is set to the end of the task.
 */
const captureLongTaskEvent = ({
  route,
  inForeground,
  durationMs,
  endDateTimestamp,
}: {
  route: string | undefined;
  inForeground: boolean | undefined;
  durationMs: number;
  endDateTimestamp: number;
}): void => {
  captureEvent(
    {
      level: 'warning',
      // The events have no stack, so `dedupeIntegration` drops an event with the same message as the previous one.
      message: `${EVENT_MESSAGE} for ${Math.round(durationMs)} ms`,
      timestamp: endDateTimestamp,
      fingerprint: route ? [EVENT_FINGERPRINT, route] : [EVENT_FINGERPRINT],
      contexts: {
        long_task: { duration_ms: durationMs },
        app: {
          ...(route && { view_names: [route] }),
          ...(inForeground !== undefined && { in_foreground: inForeground }),
        },
      },
    },
    { data: { [LONG_TASK_EVENT_HINT]: true } },
  );
};

/**
 * React Native delivers long task entries with idle priority, which can be long after the task ends.
 * The reporter reads the context from its history at the start time of the task.
 */
const createMetricReporter = (
  client: Client,
  routes: Change<string>[],
  appStates: Change<AppStateStatus>[],
): MetricReporter => {
  const rootSpans: RootSpanRecord[] = [];
  let waitingForAppStartEnd: LongTaskMetric[] | undefined = [];
  // The phase covers only the first app start of the JS runtime.
  let appStartEndMs: number | undefined;

  const report = ({ startTimestamp, durationMs }: LongTaskMetric): void => {
    const attributes: Record<string, string | boolean> = { [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: METRIC_ORIGIN };

    const route = valueAt(routes, startTimestamp);
    if (route) {
      attributes[ATTRIBUTE_ROUTE_ID] = route;
    }

    const inForeground = inForegroundAt(appStates, startTimestamp);
    if (inForeground !== undefined) {
      attributes['app.in_foreground'] = inForeground;
    }

    if (appStartEndMs !== undefined) {
      attributes['app.start_phase'] = startTimestamp * 1000 < appStartEndMs ? 'starting' : 'steady_state';
    }

    const rootSpan = rootSpanAt(rootSpans, startTimestamp);
    const rootSpanName = rootSpan && spanToJSON(rootSpan).description;
    if (rootSpanName) {
      attributes[SEMANTIC_ATTRIBUTE_SENTRY_SEGMENT_NAME] = rootSpanName;
    }

    // The trace and the span of the metric come from the same root span as its name.
    withActiveSpan(rootSpan ?? null, () => {
      metrics.distribution(METRIC_NAME, durationMs, { unit: 'millisecond', attributes });
    });
  };

  const reportWaitingForAppStartEnd = (): void => {
    const longTasks = waitingForAppStartEnd ?? [];
    waitingForAppStartEnd = undefined;
    longTasks.forEach(report);
  };

  (client as ReactNativeClient).on('appStartEnd', (timestampMs: number | undefined) => {
    appStartEndMs = timestampMs;
    reportWaitingForAppStartEnd();
  });
  client.on('spanStart', (span: Span) => {
    if (isRootSpan(span)) {
      push(rootSpans, { span });
    }
  });
  client.on('spanEnd', (span: Span) => {
    const record = isRootSpan(span) && rootSpans.find(r => r.span === span);
    if (record) {
      // An idle span records the end of its last child, but it stays open until now.
      record.endTimestamp = timestampInSeconds();
    }
  });

  // Without the app start end, the phase of a task is unknown. The tasks wait for it until the deadline.
  const appStartEndDeadline = setTimeout(reportWaitingForAppStartEnd, APP_START_END_DEADLINE_MS);

  // A flush ends the wait for good, so `Sentry.flush()` or a fatal error sends the waiting tasks without the phase.
  // The client drains the metric buffer in an earlier `flush` hook, so the released tasks need a second drain.
  client.on('flush', () => {
    if (waitingForAppStartEnd?.length) {
      reportWaitingForAppStartEnd();
      _INTERNAL_flushMetricsBuffer(client);
    }
  });
  client.on('close', () => clearTimeout(appStartEndDeadline));

  return {
    report: longTask => {
      if (waitingForAppStartEnd) {
        waitingForAppStartEnd.push(longTask);
        if (waitingForAppStartEnd.length > MAX_HISTORY_LENGTH) {
          report(waitingForAppStartEnd.shift()!);
        }
      } else {
        report(longTask);
      }
    },
    stopWaiting: reportWaitingForAppStartEnd,
  };
};

const push = <T>(list: T[], item: T): void => {
  list.push(item);
  if (list.length > MAX_HISTORY_LENGTH) {
    list.shift();
  }
};

const valueAt = <T>(changes: Change<T>[], timestamp: number): T | undefined => {
  for (let i = changes.length - 1; i >= 0; i--) {
    const change = changes[i];
    if (change && change.timestamp <= timestamp) {
      return change.value;
    }
  }
  return undefined;
};

const inForegroundAt = (appStates: Change<AppStateStatus>[], timestamp: number): boolean | undefined => {
  const appState = valueAt(appStates, timestamp);
  return appState && appState !== 'unknown' ? appState === 'active' : undefined;
};

const rootSpanAt = (records: RootSpanRecord[], timestamp: number): Span | undefined => {
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i];
    if (
      record &&
      spanToJSON(record.span).start_timestamp <= timestamp &&
      (record.endTimestamp === undefined || timestamp < record.endTimestamp)
    ) {
      return record.span;
    }
  }
  return undefined;
};

const getOpenRootSpan = (): Span | undefined => {
  const activeSpan = getActiveSpan();
  const rootSpan = activeSpan && getRootSpan(activeSpan);
  return rootSpan?.isRecording() ? rootSpan : undefined;
};

/**
 * Each real child span restarts the idle timeout of a navigation transaction. Only the tasks that start
 * within the idle timeout after the last other child can extend it, so recurring long tasks do not keep
 * the transaction open until the final timeout.
 */
const startsInIdleWindow = (rootSpan: Span, startTimestamp: number): boolean => {
  const idleTimeoutMs =
    getCurrentReactNativeTracingIntegration()?.options.idleTimeoutMs ?? defaultIdleOptions.idleTimeout;
  let lastChildEnd = spanToJSON(rootSpan).start_timestamp;
  for (const child of getSpanDescendants(rootSpan)) {
    const { op, timestamp } = spanToJSON(child);
    if (child === rootSpan || op === SPAN_OP) {
      continue;
    }
    if (timestamp === undefined) {
      return true;
    }
    lastChildEnd = Math.max(lastChildEnd, timestamp);
  }
  return startTimestamp <= lastChildEnd + idleTimeoutMs / 1000;
};
