import type { Client, Scope, Span, SpanJSON, StartSpanOptions } from '@sentry/core';

import {
  debug,
  generateSpanId,
  generateTraceId,
  getActiveSpan,
  getClient,
  getCurrentScope,
  SEMANTIC_ATTRIBUTE_SENTRY_OP,
  SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN,
  SentryNonRecordingSpan,
  spanIsSampled,
  SPAN_STATUS_ERROR,
  spanToJSON,
  startIdleSpan as coreStartIdleSpan,
} from '@sentry/core';
import { AppState, Platform } from 'react-native';

import type { ReactNativeClient } from '../client';

import { isRootSpan } from '../utils/span';
import { NATIVE } from '../wrapper';
import { adjustTransactionDuration, cancelInBackground } from './onSpanEndUtils';
import {
  SPAN_ORIGIN_AUTO_INTERACTION,
  SPAN_ORIGIN_AUTO_NAVIGATION_CUSTOM,
  SPAN_ORIGIN_MANUAL_INTERACTION,
} from './origin';
import { BEFORE_IDLE_SPAN_END_HOOK } from './utils';

export const DEFAULT_NAVIGATION_SPAN_NAME = 'Route Change';

export const defaultIdleOptions: {
  /**
   * The time that has to pass without any span being created.
   * If this time is exceeded, the idle span will finish.
   *
   * @default 1_000 (ms)
   */
  idleTimeout: number;

  /**
   * The max. time an idle span may run.
   * If this time is exceeded, the idle span will finish no matter what.
   *
   * @default 600_000 (ms)
   */
  finalTimeout: number;
} = {
  idleTimeout: 1_000,
  finalTimeout: 600_000,
};

export const startIdleNavigationSpan = (
  startSpanOption: StartSpanOptions,
  {
    finalTimeout = defaultIdleOptions.finalTimeout,
    idleTimeout = defaultIdleOptions.idleTimeout,
    isAppRestart = false,
  }: Partial<typeof defaultIdleOptions> & { isAppRestart?: boolean } = {},
): Span | undefined => {
  const client = getClient();
  if (!client) {
    debug.warn("[startIdleNavigationSpan] Can't create route change span, missing client.");
    return undefined;
  }

  const activeSpan = getActiveSpan();
  const isActiveSpanInteraction = activeSpan && isRootSpan(activeSpan) && isSentryInteractionSpan(activeSpan);

  clearActiveSpanFromScope(getCurrentScope());

  // Don't cancel user interaction spans when starting from runApplication (app restart/reload).
  // This preserves the span context for error capture and replay recording.
  if (isActiveSpanInteraction && isAppRestart) {
    debug.log(
      `[startIdleNavigationSpan] Not canceling ${
        spanToJSON(activeSpan).op
      } transaction because navigation is from app restart - preserving error context.`,
    );
    // Don't end the span - it will timeout naturally and remains available for error/replay processing
  } else if (isActiveSpanInteraction) {
    debug.log(
      `[startIdleNavigationSpan] Canceling ${
        spanToJSON(activeSpan).op
      } transaction because of a new navigation root span.`,
    );
    activeSpan.setStatus({ code: SPAN_STATUS_ERROR, message: 'cancelled' });
    activeSpan.end();
  }

  const finalStartSpanOptions = {
    ...getDefaultIdleNavigationSpanOptions(),
    ...startSpanOption,
  };

  const idleSpan = startIdleSpan(finalStartSpanOptions, { finalTimeout, idleTimeout });
  debug.log(
    `[startIdleNavigationSpan] Starting ${finalStartSpanOptions.op || 'unknown op'} transaction "${
      finalStartSpanOptions.name
    }" on scope`,
  );

  adjustTransactionDuration(client, idleSpan, finalTimeout);

  idleSpan.setAttribute(SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN, SPAN_ORIGIN_AUTO_NAVIGATION_CUSTOM);
  return idleSpan;
};

/**
 * Starts an idle span from `@sentry/core` with React Native application
 * context awareness.
 *
 * - Span will be started with new propagation context.
 * - Span will be canceled if the app goes to background.
 */
export const startIdleSpan = (
  startSpanOption: StartSpanOptions,
  { finalTimeout, idleTimeout }: { finalTimeout: number | undefined; idleTimeout: number | undefined },
): Span => {
  const client = getClient();
  if (!client) {
    debug.warn("[startIdleSpan] Can't create idle span, missing client.");
    return new SentryNonRecordingSpan();
  }

  const currentAppState = AppState.currentState;
  if (currentAppState === 'background' || (Platform.OS === 'ios' && currentAppState === 'inactive')) {
    debug.log(
      `[startIdleSpan] App is already in '${currentAppState}' state, not starting span for ${startSpanOption.name}`,
    );
    return new SentryNonRecordingSpan();
  }

  getCurrentScope().setPropagationContext({ traceId: generateTraceId(), sampleRand: Math.random() });

  const span = coreStartIdleSpan(startSpanOption, {
    finalTimeout,
    idleTimeout,
    // Children added before the end move the trimmed end of the idle span.
    beforeSpanEnd: idleSpan => (client as ReactNativeClient).emit(BEFORE_IDLE_SPAN_END_HOOK, idleSpan),
  });
  syncPropagationContextToNative(span);
  cancelInBackground(client, span);
  return span;
};

/**
 * Returns the default options for the idle navigation span.
 */
export function getDefaultIdleNavigationSpanOptions(): StartSpanOptions {
  return {
    name: DEFAULT_NAVIGATION_SPAN_NAME,
    op: 'navigation',
    forceTransaction: true,
    scope: getCurrentScope(),
  };
}

/**
 * Checks if the span is a Sentry User Interaction span.
 */
export function isSentryInteractionSpan(span: Span): boolean {
  return [SPAN_ORIGIN_AUTO_INTERACTION, SPAN_ORIGIN_MANUAL_INTERACTION].includes(spanToJSON(span).origin || '');
}

export const SCOPE_SPAN_FIELD = '_sentrySpan';

export type ScopeWithMaybeSpan = Scope & {
  [SCOPE_SPAN_FIELD]?: Span;
};

/**
 * Removes the active span from the scope.
 */
export function clearActiveSpanFromScope(scope: ScopeWithMaybeSpan): void {
  // oxlint-disable-next-line typescript-eslint(no-dynamic-delete)
  delete scope[SCOPE_SPAN_FIELD];
}

/**
 * Ensures that all created spans have an operation name.
 */
export function addDefaultOpForSpanFrom(client: Client): void {
  client.on('spanStart', (span: Span) => {
    if (!spanToJSON(span).op) {
      span.setAttribute(SEMANTIC_ATTRIBUTE_SENTRY_OP, 'default');
    }
  });
}

export const SPAN_THREAD_ID = 'thread.id';
export const SPAN_THREAD_NAME = 'thread.name';
export const SPAN_THREAD_NAME_MAIN = 'main';
export const SPAN_THREAD_NAME_JAVASCRIPT = 'javascript';

/**
 * Adds Javascript thread info to spans.
 * Ref: https://reactnative.dev/architecture/threading-model
 */
export function addThreadInfoToSpan(client: Client): void {
  client.on('spanStart', (span: Span) => {
    if (!spanToJSON(span).data?.[SPAN_THREAD_NAME]) {
      span.setAttribute(SPAN_THREAD_NAME, SPAN_THREAD_NAME_JAVASCRIPT);
    }
  });
}

/**
 * Sets the Main thread info to the span.
 */
export function setMainThreadInfo(spanJSON: SpanJSON): SpanJSON {
  spanJSON.data = spanJSON.data || {};
  spanJSON.data[SPAN_THREAD_NAME] = SPAN_THREAD_NAME_MAIN;
  return spanJSON;
}

/**
 * Pushes a root span's propagation context to the native scope so that
 * native HTTP instrumentation (OkHttp on Android, URLSession on iOS) attaches
 * the correct traceId and appears in the same trace as the JS transaction.
 * Without a span, it pushes the active span's context, or the current scope's
 * propagation context when no span is active.
 *
 * Called directly from `startIdleSpan`, right after the idle span (navigation
 * or user interaction) becomes the active span on the scope, and from
 * `ReactNativeClient` once native init finishes, because the native SDK start
 * replaces the native scope. Background roots
 * like app-start or expo-updates, which are created with plain
 * `startInactiveSpan({ forceTransaction: true })` and never go through
 * `startIdleSpan`, are naturally excluded and so never clobber an in-flight
 * idle span's native context.
 */
export function syncPropagationContextToNative(span: Span | undefined = getActiveSpan()): void {
  const { traceId, propagationSpanId, sampled, sampleRand } = getCurrentScope().getPropagationContext();
  NATIVE.setCurrentScopePropagationContext(
    span
      ? {
          traceId: span.spanContext().traceId,
          spanId: span.spanContext().spanId,
          sampled: spanIsSampled(span),
          sampleRand,
        }
      : {
          traceId,
          spanId: propagationSpanId ?? generateSpanId(),
          sampleRand,
          ...(sampled !== undefined && { sampled }),
        },
  );
}
