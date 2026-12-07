import type { ErrorEvent, Event, Integration, SpanJSON, TransactionEvent } from '@sentry/core';

import {
  debug,
  getCurrentScope,
  getGlobalScope,
  getIsolationScope,
  SEMANTIC_ATTRIBUTE_SENTRY_OP,
  SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN,
  SentryNonRecordingSpan,
  setCurrentClient,
  spanToJSON,
  startInactiveSpan,
  timestampInSeconds,
} from '@sentry/core';

import type { NativeAppStartResponse } from '../../../src/js/NativeRNSentry';

import {
  APP_START_COLD as APP_START_COLD_MEASUREMENT,
  APP_START_WARM as APP_START_WARM_MEASUREMENT,
} from '../../../src/js/measurements';
import {
  APP_START as APP_START_OP,
  APP_START_COLD as APP_START_COLD_OP,
  APP_START_EXTENDED as APP_START_EXTENDED_OP,
  APP_START_WARM as APP_START_WARM_OP,
  UI_LOAD,
} from '../../../src/js/tracing';
import {
  _appLoaded,
  _captureAppStart,
  _clearAppStartEndData,
  _clearRootComponentCreationTimestampMs,
  _extendAppStart,
  _finishExtendedAppStart,
  _getExtendedAppStartSpan,
  _setAppStartEndData,
  _setRootComponentCreationTimestampMs,
  appStartIntegration,
  setRootComponentCreationTimestampMs,
} from '../../../src/js/tracing/integrations/appStart';
import { SPAN_ORIGIN_AUTO_APP_START, SPAN_ORIGIN_MANUAL_APP_START } from '../../../src/js/tracing/origin';
import * as ReactNativeTracing from '../../../src/js/tracing/reactnativetracing';
import {
  SEMANTIC_ATTRIBUTE_APP_VITALS_START_SCREEN,
  SEMANTIC_ATTRIBUTE_APP_VITALS_START_TYPE,
  SEMANTIC_ATTRIBUTE_APP_VITALS_START_VALUE,
} from '../../../src/js/tracing/semanticAttributes';
import { SPAN_THREAD_NAME, SPAN_THREAD_NAME_MAIN, startIdleNavigationSpan } from '../../../src/js/tracing/span';
import { getTimeOriginMilliseconds } from '../../../src/js/tracing/utils';
import { RN_GLOBAL_OBJ } from '../../../src/js/utils/worldwide';
import { NATIVE } from '../../../src/js/wrapper';
import { mockAppRegistryIntegration } from '../../mocks/appRegistryIntegrationMock';
import { getDefaultTestClientOptions, TestClient } from '../../mocks/client';
import { mockFunction } from '../../testutils';

type AppStartIntegrationTest = ReturnType<typeof appStartIntegration> & {
  setFirstStartedActiveRootSpanId: (spanId: string | undefined) => void;
};

let dateNowSpy: jest.SpyInstance;

jest.mock('../../../src/js/wrapper', () => {
  return {
    NATIVE: {
      fetchNativeAppStart: jest.fn(),
      fetchNativeFrames: jest.fn(() => Promise.resolve()),
      fetchNativeFramesDelay: jest.fn(() => Promise.resolve(null)),
      disableNativeFramesTracking: jest.fn(() => Promise.resolve()),
      enableNativeFramesTracking: jest.fn(() => Promise.resolve()),
      setCurrentScopePropagationContext: jest.fn(),
      enableNative: true,
    },
  };
});

jest.mock('../../../src/js/tracing/utils', () => {
  const originalUtils = jest.requireActual('../../../src/js/tracing/utils');

  return {
    ...originalUtils,
    getTimeOriginMilliseconds: jest.fn(),
  };
});

jest.mock('@sentry/core', () => {
  const originalUtils = jest.requireActual('@sentry/core');

  return {
    ...originalUtils,
    timestampInSeconds: jest.fn(originalUtils.timestampInSeconds),
  };
});

describe('App Start Integration', () => {
  beforeEach(() => {
    mockReactNativeBundleExecutionStartTimestamp();
    jest.clearAllMocks();
  });

  afterEach(() => {
    clearReactNativeBundleExecutionStartTimestamp();
  });

  describe('Standalone App Start', () => {
    it('Adds Cold App Start Span to Active Span', async () => {
      const [timeOriginMilliseconds, appStartTimeMilliseconds] = mockAppStart({ cold: true });

      const actualEvent = await captureStandAloneAppStart();
      expect(actualEvent).toEqual(
        expectEventWithStandaloneColdAppStart(actualEvent, { timeOriginMilliseconds, appStartTimeMilliseconds }),
      );
    });

    it('Adds Warm App Start Span to Active Span', async () => {
      const [timeOriginMilliseconds, appStartTimeMilliseconds] = mockAppStart({ cold: false });

      const actualEvent = await captureStandAloneAppStart();
      expect(actualEvent).toEqual(
        expectEventWithStandaloneWarmAppStart(actualEvent, { timeOriginMilliseconds, appStartTimeMilliseconds }),
      );
    });

    // Byte-level lock on the opt-in standalone `app.start` (Span V2) cold event. Guards the V2
    // encoding (op `app.start`, name `App Start`, `app.vitals.start.*` attributes, no legacy
    // per-type span or `app_start_*` measurement) against accidental regressions. Only dynamic
    // ids/timestamps are matched.
    it('matches the locked standalone (opt-in) cold app start event', async () => {
      // Reset module-level state so the snapshot is hermetic and order-independent.
      _clearAppStartEndData();
      _clearRootComponentCreationTimestampMs();
      mockAppStart({ cold: true });

      const actualEvent = await captureStandAloneAppStart();
      expect(actualEvent as unknown).toMatchSnapshot({
        event_id: expect.any(String),
        start_timestamp: expect.any(Number),
        timestamp: expect.any(Number),
        contexts: {
          trace: {
            span_id: expect.any(String),
            trace_id: expect.any(String),
          },
        },
        spans: [
          {
            span_id: expect.any(String),
            parent_span_id: expect.any(String),
            trace_id: expect.any(String),
            start_timestamp: expect.any(Number),
            timestamp: expect.any(Number),
          },
        ],
      });
    });

    it('sets app.vitals.start.screen from the current route', async () => {
      const [timeOriginMilliseconds, appStartTimeMilliseconds] = mockAppStart({ cold: true });
      const screenSpy = jest
        .spyOn(ReactNativeTracing, 'getCurrentReactNativeTracingIntegration')
        .mockReturnValue({ state: { currentRoute: 'HomeScreen' } } as ReturnType<
          typeof ReactNativeTracing.getCurrentReactNativeTracingIntegration
        >);

      try {
        const actualEvent = await captureStandAloneAppStart();
        expect(actualEvent).toEqual(
          expectEventWithStandaloneColdAppStart(actualEvent, { timeOriginMilliseconds, appStartTimeMilliseconds }),
        );
        expect(actualEvent?.contexts?.trace?.data?.[SEMANTIC_ATTRIBUTE_APP_VITALS_START_SCREEN]).toBe('HomeScreen');
        expectStandaloneChildrenHaveAppStartVitals(actualEvent, { type: 'cold', screen: 'HomeScreen' });
      } finally {
        screenSpy.mockRestore();
      }
    });

    it('omits app.vitals.start.screen when no route has been registered', async () => {
      mockAppStart({ cold: true });

      const actualEvent = await captureStandAloneAppStart();
      expect(actualEvent?.contexts?.trace?.data).not.toHaveProperty(SEMANTIC_ATTRIBUTE_APP_VITALS_START_SCREEN);
      expectStandaloneChildrenHaveAppStartVitals(actualEvent, { type: 'cold' });
    });

    it('copies app.vitals.start.type onto standalone children including native spans', async () => {
      mockAppStart({ cold: false, enableNativeSpans: true });

      const actualEvent = await captureStandAloneAppStart();
      expectStandaloneChildrenHaveAppStartVitals(actualEvent, { type: 'warm' });
    });

    it('Does not add any spans or measurements when App Start Span is longer than threshold', async () => {
      set__DEV__(false);
      mockTooLongAppStart();

      const actualEvent = await captureStandAloneAppStart();
      expect(actualEvent).toStrictEqual(undefined);
    });

    it('Does add App Start Span spans and measurements longer than threshold in development builds', async () => {
      set__DEV__(true);
      const [timeOriginMilliseconds, appStartTimeMilliseconds] = mockTooLongAppStart();

      const actualEvent = await captureStandAloneAppStart();
      expect(actualEvent).toEqual(
        expectEventWithStandaloneWarmAppStart(actualEvent, { timeOriginMilliseconds, appStartTimeMilliseconds }),
      );
    });

    // The age threshold (`MAX_APP_START_AGE_MS`) only makes sense for the non-standalone path,
    // where app start is attached to a later navigation transaction. For standalone the
    // transaction *is* the app start, and at the bounds check `event.start_timestamp` still holds
    // the span creation time (corrected to the native app start time afterwards). On slow devices
    // that gap can exceed the threshold, so the age check is skipped for standalone — a valid
    // (short-duration) app start must still be sent in production builds.
    it('Sends standalone app start whose timestamp is older than the age threshold (slow device)', async () => {
      set__DEV__(false);
      const [timeOriginMilliseconds, appStartTimeMilliseconds, appStartDurationMilliseconds] = mockTooOldAppStart();

      const actualEvent = await captureStandAloneAppStart();
      expect(actualEvent).toEqual(
        expectEventWithStandaloneWarmAppStart(actualEvent, {
          timeOriginMilliseconds,
          appStartTimeMilliseconds,
          appStartDurationMilliseconds,
        }),
      );
    });

    it('Does add App Start Span older than threshold in development builds', async () => {
      set__DEV__(true);
      const [timeOriginMilliseconds, appStartTimeMilliseconds, appStartDurationMilliseconds] = mockTooOldAppStart();

      const actualEvent = await captureStandAloneAppStart();
      expect(actualEvent).toEqual(
        expectEventWithStandaloneWarmAppStart(actualEvent, {
          timeOriginMilliseconds,
          appStartTimeMilliseconds,
          appStartDurationMilliseconds,
        }),
      );
    });

    it('Does not create app start transaction if has_fetched == true', async () => {
      mockAppStart({ has_fetched: true });

      const actualEvent = await captureStandAloneAppStart();
      expect(actualEvent).toStrictEqual(undefined);
    });

    it('Does not add bundle execution span when bundle start time is missing', async () => {
      clearReactNativeBundleExecutionStartTimestamp();

      const actualEvent = await captureStandAloneAppStart();
      expect(actualEvent).toStrictEqual(undefined);
    });

    it('Adds bundle execution span', async () => {
      _clearRootComponentCreationTimestampMs();
      mockReactNativeBundleExecutionStartTimestamp();
      const [timeOriginMilliseconds] = mockAppStart({ cold: true });

      const actualEvent = await captureStandAloneAppStart();

      const rootSpanId = actualEvent!.contexts!.trace!.span_id;
      const bundleStartSpan = actualEvent!.spans!.find(
        ({ description }) => description === 'JS Bundle Execution Start',
      );

      // Span V2: the transaction itself is the app start; no per-type `Cold Start` child span.
      expect(actualEvent!.contexts!.trace!.op).toBe(APP_START_OP);
      expect(actualEvent!.spans!.find(({ description }) => description === 'Cold Start')).toBeUndefined();
      expect(bundleStartSpan).toEqual(
        expect.objectContaining(<Partial<SpanJSON>>{
          description: 'JS Bundle Execution Start',
          start_timestamp: expect.closeTo((timeOriginMilliseconds - 50) / 1000),
          timestamp: expect.closeTo((timeOriginMilliseconds - 50) / 1000),
          parent_span_id: rootSpanId, // parent is the root app start transaction span
          op: APP_START_OP,
          data: {
            [SEMANTIC_ATTRIBUTE_SENTRY_OP]: APP_START_OP,
            [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: SPAN_ORIGIN_AUTO_APP_START,
            [SEMANTIC_ATTRIBUTE_APP_VITALS_START_TYPE]: 'cold',
          },
        }),
      );
    });

    it('adds bundle execution before react root via private api (used by Sentry.wrap())', async () => {
      mockReactNativeBundleExecutionStartTimestamp();
      const [timeOriginMilliseconds] = mockAppStart({ cold: true });
      _setRootComponentCreationTimestampMs(timeOriginMilliseconds - 10);

      const actualEvent = await captureStandAloneAppStart();

      const rootSpanId = actualEvent!.contexts!.trace!.span_id;
      const bundleStartSpan = actualEvent!.spans!.find(
        ({ description }) => description === 'JS Bundle Execution Before React Root',
      );

      expect(actualEvent!.contexts!.trace!.op).toBe(APP_START_OP);
      expect(bundleStartSpan).toEqual(
        expect.objectContaining(<Partial<SpanJSON>>{
          description: 'JS Bundle Execution Before React Root',
          start_timestamp: expect.closeTo((timeOriginMilliseconds - 50) / 1000),
          timestamp: (timeOriginMilliseconds - 10) / 1000,
          parent_span_id: rootSpanId, // parent is the root app start transaction span
          op: APP_START_OP,
          data: {
            [SEMANTIC_ATTRIBUTE_SENTRY_OP]: APP_START_OP,
            [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: SPAN_ORIGIN_AUTO_APP_START,
            [SEMANTIC_ATTRIBUTE_APP_VITALS_START_TYPE]: 'cold',
          },
        }),
      );
    });

    it('adds native spans as a child of the app start transaction', async () => {
      const [timeOriginMilliseconds] = mockAppStart({
        cold: true,
        enableNativeSpans: true,
      });

      const actualEvent = await captureStandAloneAppStart();

      const rootSpanId = actualEvent!.contexts!.trace!.span_id;
      const nativeSpan = actualEvent!.spans!.find(({ description }) => description === 'test native app start span');

      expect(actualEvent!.contexts!.trace!.op).toBe(APP_START_OP);
      expect(nativeSpan).toEqual(
        expect.objectContaining(<Partial<SpanJSON>>{
          description: 'test native app start span',
          start_timestamp: (timeOriginMilliseconds - 100) / 1000,
          timestamp: (timeOriginMilliseconds - 50) / 1000,
          parent_span_id: rootSpanId, // parent is the root app start transaction span
          op: APP_START_OP,
          data: {
            [SEMANTIC_ATTRIBUTE_SENTRY_OP]: APP_START_OP,
            [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: SPAN_ORIGIN_AUTO_APP_START,
            [SPAN_THREAD_NAME]: SPAN_THREAD_NAME_MAIN,
            [SEMANTIC_ATTRIBUTE_APP_VITALS_START_TYPE]: 'cold',
          },
        }),
      );
    });

    it('adds ui kit init full length as a child of the main app start span', async () => {
      const timeOriginMilliseconds = Date.now();
      mockAppStart({
        cold: true,
        enableNativeSpans: true,
        customNativeSpans: [
          {
            description: 'UIKit init', // init with lower case is emitted by the native layer
            start_timestamp_ms: timeOriginMilliseconds - 100,
            end_timestamp_ms: timeOriginMilliseconds - 60,
          },
        ],
      });
      mockReactNativeBundleExecutionStartTimestamp();

      const actualEvent = await captureStandAloneAppStart();

      const nativeSpan = actualEvent!.spans!.find(({ description }) => description?.startsWith('UIKit Init'));

      expect(nativeSpan).toBeDefined();
      expect(nativeSpan).toEqual(
        expect.objectContaining(<Partial<SpanJSON>>{
          description: 'UIKit Init',
          start_timestamp: (timeOriginMilliseconds - 100) / 1000,
          timestamp: (timeOriginMilliseconds - 60) / 1000,
          origin: SPAN_ORIGIN_AUTO_APP_START,
          data: expect.objectContaining({
            [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: SPAN_ORIGIN_AUTO_APP_START,
          }),
        }),
      );
    });

    it('adds ui kit init start mark as a child of the main app start span', async () => {
      const timeOriginMilliseconds = Date.now();
      mockAppStart({
        cold: true,
        enableNativeSpans: true,
        customNativeSpans: [
          {
            description: 'UIKit init', // init with lower case is emitted by the native layer
            start_timestamp_ms: timeOriginMilliseconds - 100,
            end_timestamp_ms: timeOriginMilliseconds - 20, // After mocked bundle execution start
          },
        ],
      });
      mockReactNativeBundleExecutionStartTimestamp();

      const actualEvent = await captureStandAloneAppStart();

      const nativeRuntimeInitSpan = actualEvent!.spans!.find(({ description }) =>
        description?.startsWith('UIKit Init to JS Exec Start'),
      );

      expect(nativeRuntimeInitSpan).toBeDefined();
      expect(nativeRuntimeInitSpan).toEqual(
        expect.objectContaining(<Partial<SpanJSON>>{
          description: 'UIKit Init to JS Exec Start',
          start_timestamp: (timeOriginMilliseconds - 100) / 1000,
          timestamp: expect.closeTo((timeOriginMilliseconds - 50) / 1000),
          origin: SPAN_ORIGIN_AUTO_APP_START,
          data: expect.objectContaining({
            [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: SPAN_ORIGIN_AUTO_APP_START,
          }),
        }),
      );
    });

    it('Does not add app start span twice', async () => {
      getCurrentScope().clear();
      getIsolationScope().clear();
      getGlobalScope().clear();

      const [timeOriginMilliseconds, appStartTimeMilliseconds] = mockAppStart({ cold: true });

      const integration = appStartIntegration({
        standalone: true,
      });
      const client = new TestClient({
        ...getDefaultTestClientOptions(),
        tracesSampleRate: 1.0,
        enableAppStartTracking: true,
      });
      setCurrentClient(client);

      integration.setup(client);
      await integration.captureStandaloneAppStart();
      const actualEvent = client.event;
      expect(actualEvent).toEqual(
        expectEventWithStandaloneColdAppStart(actualEvent, { timeOriginMilliseconds, appStartTimeMilliseconds }),
      );

      client.event = undefined;
      await integration.captureStandaloneAppStart();
      const secondEvent = client.event;
      expect(secondEvent).toBe(undefined);
    });

    it('Does not add app start span when marked as fetched from the native layer', async () => {
      mockFunction(NATIVE.fetchNativeAppStart).mockResolvedValue({
        type: 'cold',
        has_fetched: true,
        spans: [],
      });

      const actualEvent = await captureStandAloneAppStart();
      expect(actualEvent).toStrictEqual(undefined);
      expect(NATIVE.fetchNativeAppStart).toHaveBeenCalledTimes(1);
    });

    it('Does not add app start if native returns null', async () => {
      mockFunction(NATIVE.fetchNativeAppStart).mockResolvedValue(null);

      const actualEvent = await captureStandAloneAppStart();
      expect(actualEvent).toStrictEqual(undefined);
      expect(NATIVE.fetchNativeAppStart).toHaveBeenCalledTimes(1);
    });

    it('Attaches app start to standalone transaction even when navigation transaction starts first', async () => {
      // This test simulates the Android scenario where React Navigation auto-instrumentation
      // starts a navigation transaction before the standalone app start transaction is created.
      // The fix ensures that when standalone: true, the span ID check is skipped so app start
      // can be attached to the standalone transaction even if a navigation transaction started first.
      getCurrentScope().clear();
      getIsolationScope().clear();
      getGlobalScope().clear();

      mockAppStart({ cold: true });

      const integration = appStartIntegration({
        standalone: true,
      });
      const client = new TestClient({
        ...getDefaultTestClientOptions(),
        enableAppStartTracking: true,
        tracesSampleRate: 1.0,
      });
      setCurrentClient(client);
      integration.setup(client);

      // Simulate a navigation transaction starting first (like React Navigation auto-instrumentation)
      // This will set firstStartedActiveRootSpanId to the navigation span's ID
      const navigationSpan = startInactiveSpan({
        name: 'calendar/home',
        op: 'navigation',
        forceTransaction: true,
      });
      const navigationSpanId = navigationSpan?.spanContext().spanId;
      if (navigationSpan) {
        navigationSpan.end();
      }

      // Now capture standalone app start - it should still work even though navigation span started first
      // The standalone transaction will have a different span ID, but the fix skips the check
      await integration.captureStandaloneAppStart();

      const actualEvent = client.event as TransactionEvent | undefined;
      expect(actualEvent).toBeDefined();
      expect(actualEvent?.spans).toBeDefined();
      expect(actualEvent?.spans?.length).toBeGreaterThan(0);

      // Verify that app start was attached successfully (Span V2: vitals on the root transaction)
      expect(actualEvent?.contexts?.trace?.op).toBe(APP_START_OP);
      expect(actualEvent?.contexts?.trace?.data?.[SEMANTIC_ATTRIBUTE_APP_VITALS_START_TYPE]).toBe('cold');
      expect(actualEvent?.contexts?.trace?.data?.[SEMANTIC_ATTRIBUTE_APP_VITALS_START_VALUE]).toBeDefined();

      // Verify the standalone transaction has a different span ID than the navigation transaction
      // This confirms that the span ID check was skipped (otherwise app start wouldn't be attached)
      expect(actualEvent?.contexts?.trace?.span_id).toBeDefined();
      if (navigationSpanId) {
        expect(actualEvent?.contexts?.trace?.span_id).not.toBe(navigationSpanId);
      }
    });

    it('Connects the standalone app start transaction to the active trace', async () => {
      getCurrentScope().clear();
      getIsolationScope().clear();
      getGlobalScope().clear();

      mockAppStart({ cold: true });

      const integration = appStartIntegration({ standalone: true });
      const client = new TestClient({
        ...getDefaultTestClientOptions(),
        enableAppStartTracking: true,
        tracesSampleRate: 1.0,
      });
      setCurrentClient(client);
      integration.setup(client);

      // A navigation transaction defines the active trace.
      const navigationSpan = startInactiveSpan({ name: 'home', op: 'navigation', forceTransaction: true });
      const navigationTraceId = navigationSpan?.spanContext().traceId;
      navigationSpan?.end();

      await integration.captureStandaloneAppStart();

      const actualEvent = client.event as TransactionEvent | undefined;
      expect(actualEvent?.contexts?.trace?.op).toBe(APP_START_OP);
      // The standalone app.start transaction must share the trace with the ui.load (navigation)
      // transaction so they are connected in the Sentry UI.
      expect(actualEvent?.contexts?.trace?.trace_id).toBe(navigationTraceId);
    });
  });

  describe('App Start Attached to the First Root Span', () => {
    it('Does not add App Start Span to Error Event', async () => {
      const inputEvent: ErrorEvent = {
        type: undefined,
      };

      const actualEvent = await processEvent(inputEvent);
      expect(actualEvent).toEqual({
        type: undefined,
      });
    });

    it('Attaches app start to next transaction when first root span was dropped', async () => {
      mockAppStart({ cold: true });

      const integration = appStartIntegration();
      const client = new TestClient({
        ...getDefaultTestClientOptions(),
        enableAppStartTracking: true,
        tracesSampleRate: 1.0,
      });
      setCurrentClient(client);
      integration.setup(client);
      integration.afterAllSetup(client);

      // First root span starts — locks firstStartedActiveRootSpanId
      const firstSpan = startInactiveSpan({
        name: 'First Navigation',
        forceTransaction: true,
      });

      // Simulate the span being dropped (e.g., ignoreEmptyRouteChangeTransactions
      // marking the root span via the `sentry.rn.discard_reason` attribute during
      // spanEnd processing). The tracing integration's event processor drops the
      // resulting transaction; appStart detects the marker on the next spanStart
      // and resets the lock so the next root span can attach app start data.
      firstSpan.setAttribute('sentry.rn.discard_reason', 'no_route_info');

      // Second root span starts — recordFirstStartedActiveRootSpanId detects
      // the previously locked span is no longer sampled and resets the lock
      const secondSpan = startInactiveSpan({
        name: 'Second Navigation',
        forceTransaction: true,
      });
      const secondSpanId = secondSpan.spanContext().spanId;

      // Process a transaction event matching the second span
      const event = getMinimalTransactionEvent();
      event.contexts!.trace!.span_id = secondSpanId;

      const actualEvent = await processEventWithIntegration(integration, event);

      // App start should be attached to the second transaction
      const appStartSpan = (actualEvent as TransactionEvent)?.spans?.find(
        ({ description }) => description === 'Cold Start',
      );
      expect(appStartSpan).toBeDefined();
      expect(appStartSpan).toEqual(
        expect.objectContaining({
          description: 'Cold Start',
          op: APP_START_COLD_OP,
        }),
      );
      expect((actualEvent as TransactionEvent)?.measurements?.[APP_START_COLD_MEASUREMENT]).toBeDefined();
    });

    it('Skips app start attachment for discarded transactions and preserves it for the next one', async () => {
      mockAppStart({ cold: true });

      const integration = appStartIntegration();
      const client = new TestClient({
        ...getDefaultTestClientOptions(),
        enableAppStartTracking: true,
        tracesSampleRate: 1.0,
      });
      setCurrentClient(client);
      integration.setup(client);
      integration.afterAllSetup(client);

      // First root span — gets marked for discard before its transaction event
      // reaches the app start integration's processEvent.
      const firstSpan = startInactiveSpan({ name: 'First Navigation', forceTransaction: true });
      const firstSpanId = firstSpan.spanContext().spanId;
      firstSpan.setAttribute('sentry.rn.discard_reason', 'no_route_info');

      // Simulate `appStartIntegration` (registered before `reactNativeTracingIntegration`)
      // running its processEvent on the discarded transaction. It must not
      // attach app start data nor flip `appStartDataFlushed = true`, otherwise
      // the next real transaction would lose app start.
      const discardedEvent = getMinimalTransactionEvent();
      discardedEvent.contexts!.trace!.span_id = firstSpanId;
      discardedEvent.contexts!.trace!.data = { 'sentry.rn.discard_reason': 'no_route_info' };

      const processedDiscarded = await processEventWithIntegration(integration, discardedEvent);

      // Event passes through unchanged — no app start span attached.
      const discardedColdStartSpan = (processedDiscarded as TransactionEvent)?.spans?.find(
        ({ description }) => description === 'Cold Start',
      );
      expect(discardedColdStartSpan).toBeUndefined();
      expect((processedDiscarded as TransactionEvent)?.measurements?.[APP_START_COLD_MEASUREMENT]).toBeUndefined();

      // Next real root span starts — its discard marker on the previous span
      // resets the lock and the new span gets locked.
      const secondSpan = startInactiveSpan({ name: 'Second Navigation', forceTransaction: true });
      const secondSpanId = secondSpan.spanContext().spanId;

      const realEvent = getMinimalTransactionEvent();
      realEvent.contexts!.trace!.span_id = secondSpanId;

      const actualEvent = await processEventWithIntegration(integration, realEvent);

      // App start data is still available because the discarded event did not
      // flip `appStartDataFlushed`.
      const appStartSpan = (actualEvent as TransactionEvent)?.spans?.find(
        ({ description }) => description === 'Cold Start',
      );
      expect(appStartSpan).toBeDefined();
      expect((actualEvent as TransactionEvent)?.measurements?.[APP_START_COLD_MEASUREMENT]).toBeDefined();
    });

    it('Does not lock firstStartedActiveRootSpanId to unsampled root span', async () => {
      mockAppStart({ cold: true });

      const integration = appStartIntegration();
      const client = new TestClient({
        ...getDefaultTestClientOptions(),
        enableAppStartTracking: true,
        tracesSampleRate: 1.0,
      });
      setCurrentClient(client);
      integration.setup(client);
      integration.afterAllSetup(client);

      // Simulate an unsampled root span starting first
      const unsampledSpan = new SentryNonRecordingSpan();
      client.emit('spanStart', unsampledSpan);

      // Then a sampled root span starts
      const sampledSpan = startInactiveSpan({
        name: 'Sampled Root Span',
        forceTransaction: true,
      });
      const sampledSpanId = sampledSpan.spanContext().spanId;

      // Process a transaction event matching the sampled span
      const event = getMinimalTransactionEvent();
      event.contexts!.trace!.span_id = sampledSpanId;

      const actualEvent = await processEventWithIntegration(integration, event);

      // App start should be attached to the sampled transaction
      const appStartSpan = (actualEvent as TransactionEvent)?.spans?.find(
        ({ description }) => description === 'Cold Start',
      );
      expect(appStartSpan).toBeDefined();
      expect(appStartSpan).toEqual(
        expect.objectContaining({
          description: 'Cold Start',
          op: APP_START_COLD_OP,
        }),
      );
      expect((actualEvent as TransactionEvent)?.measurements?.[APP_START_COLD_MEASUREMENT]).toBeDefined();
    });

    it('does not overwrite the native propagation context of an active navigation span', () => {
      const client = new TestClient({
        ...getDefaultTestClientOptions(),
        enableAppStartTracking: true,
        tracesSampleRate: 1.0,
      });
      setCurrentClient(client);

      const setCurrentScopePropagationContext = NATIVE.setCurrentScopePropagationContext as jest.Mock;

      // A navigation trace is already active and synced to native.
      const navSpan = startIdleNavigationSpan({ name: 'test' });
      const navCtx = navSpan!.spanContext();
      expect(setCurrentScopePropagationContext).toHaveBeenLastCalledWith(
        expect.objectContaining({ traceId: navCtx.traceId, spanId: navCtx.spanId }),
      );
      const callsBeforeAppStart = setCurrentScopePropagationContext.mock.calls.length;

      // App start is a background/inactive root span - it must not clobber the
      // native propagation context that already points at the navigation trace.
      const appStartSpan = startInactiveSpan({
        name: 'App Start',
        forceTransaction: true,
        op: APP_START_COLD_OP,
      });

      expect(setCurrentScopePropagationContext).toHaveBeenCalledTimes(callsBeforeAppStart);

      appStartSpan.end();
      navSpan!.end();
    });

    it('Adds Cold App Start Span to Active Span', async () => {
      const [timeOriginMilliseconds, appStartTimeMilliseconds] = mockAppStart({ cold: true });

      const actualEvent = await processEvent(getMinimalTransactionEvent());
      expect(actualEvent).toEqual(
        expectEventWithAttachedColdAppStart({ timeOriginMilliseconds, appStartTimeMilliseconds }),
      );
    });

    it('Adds Warm App Start Span to Active Span', async () => {
      const [timeOriginMilliseconds, appStartTimeMilliseconds] = mockAppStart({ cold: false });

      const actualEvent = await processEvent(getMinimalTransactionEvent());
      expect(actualEvent).toEqual(
        expectEventWithAttachedWarmAppStart({ timeOriginMilliseconds, appStartTimeMilliseconds }),
      );
    });

    it('Does not add any spans or measurements when App Start Span is longer than threshold', async () => {
      set__DEV__(false);
      mockTooLongAppStart();

      const actualEvent = await processEvent(getMinimalTransactionEvent());
      expect(actualEvent).toStrictEqual(getMinimalTransactionEvent());
    });

    it('Does add App Start Span spans and measurements longer than threshold in development builds', async () => {
      set__DEV__(true);
      const [timeOriginMilliseconds, appStartTimeMilliseconds] = mockTooLongAppStart();

      const actualEvent = await processEvent(getMinimalTransactionEvent());
      expect(actualEvent).toEqual(
        expectEventWithAttachedWarmAppStart({ timeOriginMilliseconds, appStartTimeMilliseconds }),
      );
    });

    it('Does not add App Start Span older than threshold', async () => {
      set__DEV__(false);
      const [timeOriginMilliseconds] = mockTooOldAppStart();

      const actualEvent = await processEvent(
        getMinimalTransactionEvent({ startTimestampSeconds: timeOriginMilliseconds }),
      );
      expect(actualEvent).toStrictEqual(getMinimalTransactionEvent({ startTimestampSeconds: timeOriginMilliseconds }));
    });

    it('Does add App Start Span older than threshold in development builds', async () => {
      set__DEV__(true);
      const [timeOriginMilliseconds, appStartTimeMilliseconds, appStartDurationMilliseconds] = mockTooOldAppStart();

      const actualEvent = await processEvent(
        getMinimalTransactionEvent({ startTimestampSeconds: timeOriginMilliseconds }),
      );
      expect(actualEvent).toEqual(
        expectEventWithAttachedWarmAppStart({
          timeOriginMilliseconds,
          appStartTimeMilliseconds,
          appStartDurationMilliseconds,
        }),
      );
    });

    it('Reports app start measurement but keeps TTID anchored to navigation when first navigation is delayed', async () => {
      set__DEV__(false);
      const { appStartTimeMilliseconds, appStartDurationMilliseconds, navigationStartTimestampSeconds } =
        mockAppStartWithFirstNavigationGap({ cold: true, gapMilliseconds: 16000 });

      const actualEvent = (await processEvent(
        getMinimalTransactionEvent({ startTimestampSeconds: navigationStartTimestampSeconds }),
      )) as TransactionEvent;

      // Start timestamp is NOT rewritten to process init — it stays at the navigation start so
      // TTID/TTFD (derived from it by the timeToDisplay integration) measure the real screen render.
      expect(actualEvent.start_timestamp).toBe(navigationStartTimestampSeconds);
      expect(actualEvent.start_timestamp).not.toBe(appStartTimeMilliseconds / 1000);

      // The app start vital is still reported.
      expect(actualEvent.measurements?.[APP_START_COLD_MEASUREMENT]).toEqual({
        value: appStartDurationMilliseconds,
        unit: 'millisecond',
      });

      // The carrier transaction is marked as a screen load.
      expect(actualEvent.contexts?.trace?.op).toBe(UI_LOAD);
      expect(actualEvent.contexts?.trace?.origin).toBe(SPAN_ORIGIN_AUTO_APP_START);

      // No process-init-anchored breakdown span is added (it would be out of the transaction bounds).
      expect(actualEvent.spans?.find(({ description }) => description === 'Cold Start')).toBeUndefined();
      // The original span is left untouched, and no span starts before the (navigation) transaction start.
      expect(actualEvent.spans).toEqual([
        {
          start_timestamp: 100,
          timestamp: 200,
          op: 'test',
          description: 'Test',
          span_id: '123',
          trace_id: '456',
          data: {},
        },
      ]);
    });

    it('Keeps app-start-anchored behavior when the first navigation follows app start promptly', async () => {
      set__DEV__(false);
      const { appStartTimeMilliseconds, appStartEndTimestampMilliseconds, navigationStartTimestampSeconds } =
        mockAppStartWithFirstNavigationGap({ cold: true, gapMilliseconds: 4000 });

      const actualEvent = (await processEvent(
        getMinimalTransactionEvent({ startTimestampSeconds: navigationStartTimestampSeconds }),
      )) as TransactionEvent;

      // Gap is under the threshold, so this is treated as the cold start's initial display: the
      // transaction start is re-anchored to process init and the Cold Start breakdown span is added.
      expect(actualEvent.start_timestamp).toBe(appStartTimeMilliseconds / 1000);
      expect(actualEvent).toEqual(
        expectEventWithAttachedColdAppStart({
          timeOriginMilliseconds: appStartEndTimestampMilliseconds,
          appStartTimeMilliseconds,
        }),
      );
    });

    it('Reports warm app start measurement while keeping TTID anchored on a delayed first navigation', async () => {
      set__DEV__(false);
      const { appStartDurationMilliseconds, navigationStartTimestampSeconds } = mockAppStartWithFirstNavigationGap({
        cold: false,
        gapMilliseconds: 16000,
      });

      const actualEvent = (await processEvent(
        getMinimalTransactionEvent({ startTimestampSeconds: navigationStartTimestampSeconds }),
      )) as TransactionEvent;

      expect(actualEvent.start_timestamp).toBe(navigationStartTimestampSeconds);
      expect(actualEvent.measurements?.[APP_START_WARM_MEASUREMENT]).toEqual({
        value: appStartDurationMilliseconds,
        unit: 'millisecond',
      });
      expect(actualEvent.spans?.find(({ description }) => description === 'Warm Start')).toBeUndefined();
    });

    it('Does not apply the delayed-first-navigation branch in development builds', async () => {
      set__DEV__(true);
      const { appStartTimeMilliseconds, navigationStartTimestampSeconds } = mockAppStartWithFirstNavigationGap({
        cold: true,
        gapMilliseconds: 16000,
      });

      const actualEvent = (await processEvent(
        getMinimalTransactionEvent({ startTimestampSeconds: navigationStartTimestampSeconds }),
      )) as TransactionEvent;

      // Dev builds keep the existing behavior (start re-anchored, breakdown span added).
      expect(actualEvent.start_timestamp).toBe(appStartTimeMilliseconds / 1000);
      expect(actualEvent.spans?.find(({ description }) => description === 'Cold Start')).toBeDefined();
    });

    it('Does not create app start transaction if has_fetched == true', async () => {
      mockAppStart({ has_fetched: true });

      const actualEvent = await processEvent(getMinimalTransactionEvent());
      expect(actualEvent).toStrictEqual(getMinimalTransactionEvent());
    });

    it('Does not add bundle execution span when bundle start time is missing', async () => {
      clearReactNativeBundleExecutionStartTimestamp();

      const actualEvent = await processEvent(getMinimalTransactionEvent());
      expect(actualEvent).toStrictEqual(getMinimalTransactionEvent());
    });

    it('Adds bundle execution span', async () => {
      _clearRootComponentCreationTimestampMs();
      mockReactNativeBundleExecutionStartTimestamp();
      const [timeOriginMilliseconds] = mockAppStart({ cold: true });

      const actualEvent = await processEvent(getMinimalTransactionEvent());

      const appStartRootSpan = actualEvent!.spans!.find(({ description }) => description === 'Cold Start');
      const bundleStartSpan = actualEvent!.spans!.find(
        ({ description }) => description === 'JS Bundle Execution Start',
      );

      expect(appStartRootSpan).toEqual(
        expect.objectContaining(<Partial<SpanJSON>>{
          description: 'Cold Start',
          span_id: expect.any(String),
          op: APP_START_COLD_OP,
          origin: SPAN_ORIGIN_AUTO_APP_START,
          data: {
            [SEMANTIC_ATTRIBUTE_SENTRY_OP]: APP_START_COLD_OP,
            [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: SPAN_ORIGIN_AUTO_APP_START,
          },
        }),
      );
      expect(bundleStartSpan).toEqual(
        expect.objectContaining(<Partial<SpanJSON>>{
          description: 'JS Bundle Execution Start',
          start_timestamp: expect.closeTo((timeOriginMilliseconds - 50) / 1000),
          timestamp: expect.closeTo((timeOriginMilliseconds - 50) / 1000),
          parent_span_id: appStartRootSpan!.span_id, // parent is the root app start span
          op: appStartRootSpan!.op, // op is the same as the root app start span
          origin: SPAN_ORIGIN_AUTO_APP_START,
          data: {
            [SEMANTIC_ATTRIBUTE_SENTRY_OP]: appStartRootSpan!.op,
            [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: SPAN_ORIGIN_AUTO_APP_START,
          },
        }),
      );
    });

    it('adds bundle execution before react root via public api', async () => {
      mockReactNativeBundleExecutionStartTimestamp();
      const [timeOriginMilliseconds] = mockAppStart({ cold: true });
      setRootComponentCreationTimestampMs(timeOriginMilliseconds - 10);

      const actualEvent = await processEvent(getMinimalTransactionEvent());

      const appStartRootSpan = actualEvent!.spans!.find(({ description }) => description === 'Cold Start');
      const bundleStartSpan = actualEvent!.spans!.find(
        ({ description }) => description === 'JS Bundle Execution Before React Root',
      );

      expect(appStartRootSpan).toEqual(
        expect.objectContaining(<Partial<SpanJSON>>{
          description: 'Cold Start',
          span_id: expect.any(String),
          op: APP_START_COLD_OP,
          origin: SPAN_ORIGIN_AUTO_APP_START,
          data: {
            [SEMANTIC_ATTRIBUTE_SENTRY_OP]: APP_START_COLD_OP,
            [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: SPAN_ORIGIN_AUTO_APP_START,
          },
        }),
      );
      expect(bundleStartSpan).toEqual(
        expect.objectContaining(<Partial<SpanJSON>>{
          description: 'JS Bundle Execution Before React Root',
          start_timestamp: expect.closeTo((timeOriginMilliseconds - 50) / 1000),
          timestamp: (timeOriginMilliseconds - 10) / 1000,
          parent_span_id: appStartRootSpan!.span_id, // parent is the root app start span
          op: appStartRootSpan!.op, // op is the same as the root app start span
          origin: SPAN_ORIGIN_MANUAL_APP_START,
          data: {
            [SEMANTIC_ATTRIBUTE_SENTRY_OP]: appStartRootSpan!.op,
            [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: SPAN_ORIGIN_MANUAL_APP_START,
          },
        }),
      );
    });

    it('adds bundle execution before react root via private api (used by Sentry.wrap())', async () => {
      mockReactNativeBundleExecutionStartTimestamp();
      const [timeOriginMilliseconds] = mockAppStart({ cold: true });
      _setRootComponentCreationTimestampMs(timeOriginMilliseconds - 10);

      const actualEvent = await processEvent(getMinimalTransactionEvent());

      const appStartRootSpan = actualEvent!.spans!.find(({ description }) => description === 'Cold Start');
      const bundleStartSpan = actualEvent!.spans!.find(
        ({ description }) => description === 'JS Bundle Execution Before React Root',
      );

      expect(appStartRootSpan).toEqual(
        expect.objectContaining(<Partial<SpanJSON>>{
          description: 'Cold Start',
          span_id: expect.any(String),
          op: APP_START_COLD_OP,
          origin: SPAN_ORIGIN_AUTO_APP_START,
          data: {
            [SEMANTIC_ATTRIBUTE_SENTRY_OP]: APP_START_COLD_OP,
            [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: SPAN_ORIGIN_AUTO_APP_START,
          },
        }),
      );
      expect(bundleStartSpan).toEqual(
        expect.objectContaining(<Partial<SpanJSON>>{
          description: 'JS Bundle Execution Before React Root',
          start_timestamp: expect.closeTo((timeOriginMilliseconds - 50) / 1000),
          timestamp: (timeOriginMilliseconds - 10) / 1000,
          parent_span_id: appStartRootSpan!.span_id, // parent is the root app start span
          op: appStartRootSpan!.op, // op is the same as the root app start span
          origin: SPAN_ORIGIN_AUTO_APP_START,
          data: {
            [SEMANTIC_ATTRIBUTE_SENTRY_OP]: appStartRootSpan!.op,
            [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: SPAN_ORIGIN_AUTO_APP_START,
          },
        }),
      );
    });

    it('adds native spans as a child of the main app start span', async () => {
      const [timeOriginMilliseconds] = mockAppStart({
        cold: true,
        enableNativeSpans: true,
      });

      const actualEvent = await processEvent(getMinimalTransactionEvent());

      const appStartRootSpan = actualEvent!.spans!.find(({ description }) => description === 'Cold Start');
      const nativeSpan = actualEvent!.spans!.find(({ description }) => description === 'test native app start span');

      expect(appStartRootSpan).toEqual(
        expect.objectContaining(<Partial<SpanJSON>>{
          description: 'Cold Start',
          span_id: expect.any(String),
          op: APP_START_COLD_OP,
          origin: SPAN_ORIGIN_AUTO_APP_START,
          data: {
            [SEMANTIC_ATTRIBUTE_SENTRY_OP]: APP_START_COLD_OP,
            [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: SPAN_ORIGIN_AUTO_APP_START,
          },
        }),
      );
      expect(nativeSpan).toEqual(
        expect.objectContaining(<Partial<SpanJSON>>{
          description: 'test native app start span',
          start_timestamp: (timeOriginMilliseconds - 100) / 1000,
          timestamp: (timeOriginMilliseconds - 50) / 1000,
          parent_span_id: appStartRootSpan!.span_id, // parent is the root app start span
          op: appStartRootSpan!.op, // op is the same as the root app start span
          origin: SPAN_ORIGIN_AUTO_APP_START,
          data: {
            [SEMANTIC_ATTRIBUTE_SENTRY_OP]: appStartRootSpan!.op,
            [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: SPAN_ORIGIN_AUTO_APP_START,
            [SPAN_THREAD_NAME]: SPAN_THREAD_NAME_MAIN,
          },
        }),
      );
    });

    it('adds ui kit init full length as a child of the main app start span', async () => {
      const timeOriginMilliseconds = Date.now();
      mockAppStart({
        cold: true,
        enableNativeSpans: true,
        customNativeSpans: [
          {
            description: 'UIKit init', // init with lower case is emitted by the native layer
            start_timestamp_ms: timeOriginMilliseconds - 100,
            end_timestamp_ms: timeOriginMilliseconds - 60,
          },
        ],
      });
      mockReactNativeBundleExecutionStartTimestamp();

      const actualEvent = await processEvent(getMinimalTransactionEvent());

      const nativeSpan = actualEvent!.spans!.find(({ description }) => description?.startsWith('UIKit Init'));

      expect(nativeSpan).toBeDefined();
      expect(nativeSpan).toEqual(
        expect.objectContaining(<Partial<SpanJSON>>{
          description: 'UIKit Init',
          start_timestamp: (timeOriginMilliseconds - 100) / 1000,
          timestamp: (timeOriginMilliseconds - 60) / 1000,
          data: expect.objectContaining({
            [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: SPAN_ORIGIN_AUTO_APP_START,
          }),
        }),
      );
    });

    it('adds ui kit init start mark as a child of the main app start span', async () => {
      const timeOriginMilliseconds = Date.now();
      mockAppStart({
        cold: true,
        enableNativeSpans: true,
        customNativeSpans: [
          {
            description: 'UIKit init', // init with lower case is emitted by the native layer
            start_timestamp_ms: timeOriginMilliseconds - 100,
            end_timestamp_ms: timeOriginMilliseconds - 20, // After mocked bundle execution start
          },
        ],
      });
      mockReactNativeBundleExecutionStartTimestamp();

      const actualEvent = await processEvent(getMinimalTransactionEvent());

      const nativeRuntimeInitSpan = actualEvent!.spans!.find(({ description }) =>
        description?.startsWith('UIKit Init to JS Exec Start'),
      );

      expect(nativeRuntimeInitSpan).toBeDefined();
      expect(nativeRuntimeInitSpan).toEqual(
        expect.objectContaining(<Partial<SpanJSON>>{
          description: 'UIKit Init to JS Exec Start',
          start_timestamp: (timeOriginMilliseconds - 100) / 1000,
          timestamp: expect.closeTo((timeOriginMilliseconds - 50) / 1000),
          data: expect.objectContaining({
            [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: SPAN_ORIGIN_AUTO_APP_START,
          }),
        }),
      );
    });

    it('run application before initial app start is flushed is ignored, app start is attached only once', async () => {
      const { mockedOnRunApplication } = mockAppRegistryIntegration();
      mockAppStart({ cold: true });

      const event = getMinimalTransactionEvent();
      const integration = setupIntegration();
      (integration as AppStartIntegrationTest).setFirstStartedActiveRootSpanId(event.contexts?.trace?.span_id);

      const registerAppStartCallback = mockedOnRunApplication.mock.calls[0][0];
      registerAppStartCallback();

      const actualFirstEvent = await processEventWithIntegration(integration, event);
      const actualSecondEvent = await processEventWithIntegration(integration, getMinimalTransactionEvent());

      expect(actualFirstEvent.measurements[APP_START_COLD_MEASUREMENT]).toBeDefined();
      expect(actualSecondEvent.measurements).toBeUndefined();
    });

    it('run application after initial app start is flushed allows attaching app start to the next root span', async () => {
      const { mockedOnRunApplication } = mockAppRegistryIntegration();
      mockAppStart({ cold: true });

      const firstEvent = getMinimalTransactionEvent();
      const integration = setupIntegration();
      (integration as AppStartIntegrationTest).setFirstStartedActiveRootSpanId(firstEvent.contexts?.trace?.span_id);

      const actualFirstEvent = await processEventWithIntegration(integration, firstEvent);

      const registerAppStartCallback = mockedOnRunApplication.mock.calls[0][0];
      registerAppStartCallback();

      mockAppStart({ cold: false });
      const secondEvent = getMinimalTransactionEvent();
      (integration as AppStartIntegrationTest).setFirstStartedActiveRootSpanId(secondEvent.contexts?.trace?.span_id);
      const actualSecondEvent = await processEventWithIntegration(integration, secondEvent);

      expect(actualFirstEvent.measurements[APP_START_COLD_MEASUREMENT]).toBeDefined();
      expect(actualSecondEvent.measurements[APP_START_WARM_MEASUREMENT]).toBeDefined();
    });

    it('emits appStartBegin on runApplication only after the app start of the run ended', async () => {
      const { mockedOnRunApplication } = mockAppRegistryIntegration();
      mockAppStart({ cold: true });
      const client = new TestClient({ ...getDefaultTestClientOptions(), enableAppStartTracking: true });
      const integration = appStartIntegration() as AppStartIntegrationTest;
      integration.setup(client);
      integration.afterAllSetup(client);
      const onAppStartBegin = jest.fn();
      client.on('appStartBegin', onAppStartBegin);
      const runApplication = mockedOnRunApplication.mock.calls[0][0];

      runApplication();
      expect(onAppStartBegin).not.toHaveBeenCalled();

      const event = getMinimalTransactionEvent();
      integration.setFirstStartedActiveRootSpanId(event.contexts?.trace?.span_id);
      await processEventWithIntegration(integration, event);
      runApplication();

      expect(onAppStartBegin).toHaveBeenCalledTimes(1);
    });

    describe('with an unsampled first root span', () => {
      let runApplication: () => void;
      let onAppStartBegin: jest.Mock;
      let onAppStartEnd: jest.Mock;

      beforeEach(() => {
        const { mockedOnRunApplication } = mockAppRegistryIntegration();
        const client = new TestClient({
          ...getDefaultTestClientOptions(),
          enableAppStartTracking: true,
          tracesSampleRate: 0,
        });
        setCurrentClient(client);
        client.init();
        const integration = appStartIntegration() as AppStartIntegrationTest;
        integration.setup(client);
        integration.afterAllSetup(client);
        onAppStartBegin = jest.fn();
        onAppStartEnd = jest.fn();
        client.on('appStartBegin', onAppStartBegin);
        client.on('appStartEnd', onAppStartEnd);
        runApplication = mockedOnRunApplication.mock.calls[0][0];
        _setAppStartEndData({ timestampMs: 1_000, endFrames: null });
      });

      afterEach(() => {
        _clearAppStartEndData();
      });

      it('emits appStartBegin on runApplication after the first root span ended the run', () => {
        startInactiveSpan({ name: 'Home', forceTransaction: true }).end();
        runApplication();

        expect(onAppStartBegin).toHaveBeenCalledTimes(1);
        expect(onAppStartEnd).toHaveBeenCalledWith(1_000);
      });

      it('does not emit the app start end of the previous run for the new run', () => {
        startInactiveSpan({ name: 'Home', forceTransaction: true }).end();
        runApplication();
        startInactiveSpan({ name: 'Home', forceTransaction: true }).end();

        expect(onAppStartEnd).toHaveBeenCalledTimes(2);
        expect(onAppStartEnd).toHaveBeenLastCalledWith(undefined);
      });

      it('emits the app start end recorded in the new run', () => {
        startInactiveSpan({ name: 'Home', forceTransaction: true }).end();
        runApplication();
        const newEndMs = timestampInSeconds() * 1000 + 500;
        _setAppStartEndData({ timestampMs: newEndMs, endFrames: null });
        startInactiveSpan({ name: 'Home', forceTransaction: true }).end();

        expect(onAppStartEnd).toHaveBeenLastCalledWith(newEndMs);
      });
    });

    it('Does not add app start span if app start end timestamp is before app start timestamp', async () => {
      mockAppStart({ cold: true, appStartEndTimestampMs: Date.now() - 1000 });

      const actualEvent = await processEvent(getMinimalTransactionEvent());
      expect(actualEvent.measurements).toBeUndefined();
    });

    it('Does not add app start span twice', async () => {
      const [timeOriginMilliseconds, appStartTimeMilliseconds] = mockAppStart({ cold: true });

      const integration = appStartIntegration();
      const client = new TestClient(getDefaultTestClientOptions());

      const firstEvent = getMinimalTransactionEvent();
      (integration as AppStartIntegrationTest).setFirstStartedActiveRootSpanId(firstEvent.contexts?.trace?.span_id);

      const actualEvent = await integration.processEvent(firstEvent, {}, client);
      expect(actualEvent).toEqual(
        expectEventWithAttachedColdAppStart({ timeOriginMilliseconds, appStartTimeMilliseconds }),
      );

      const secondEvent = await integration.processEvent(getMinimalTransactionEvent(), {}, client);
      expect(secondEvent).toStrictEqual(getMinimalTransactionEvent());
    });

    // Byte-level lock on the default (non-opt-in) cold app start event. This snapshot was
    // generated against the pre-change SDK and must remain identical after the standalone
    // changes — proving the default path is unaffected. Only inherently dynamic ids/timestamps
    // are matched; every op, description, span, measurement, and data key is locked.
    it('matches the locked default (non-standalone) cold app start event', async () => {
      // Reset module-level state so the snapshot is hermetic and order-independent.
      _clearAppStartEndData();
      _clearRootComponentCreationTimestampMs();
      mockAppStart({ cold: true });
      const actualEvent = await processEvent(getMinimalTransactionEvent());
      expect(actualEvent as unknown).toMatchSnapshot({
        start_timestamp: expect.any(Number),
        spans: [
          {},
          {
            span_id: expect.any(String),
            start_timestamp: expect.any(Number),
            timestamp: expect.any(Number),
          },
          {
            span_id: expect.any(String),
            parent_span_id: expect.any(String),
            start_timestamp: expect.any(Number),
            timestamp: expect.any(Number),
          },
        ],
      });
    });

    it('Does not add app start span when marked as fetched from the native layer', async () => {
      mockFunction(NATIVE.fetchNativeAppStart).mockResolvedValue({
        type: 'cold',
        has_fetched: true,
        spans: [],
      });

      const actualEvent = await processEvent(getMinimalTransactionEvent());
      expect(actualEvent).toStrictEqual(getMinimalTransactionEvent());
      expect(NATIVE.fetchNativeAppStart).toHaveBeenCalledTimes(1);
    });

    it('Does not add app start if native returns null', async () => {
      mockFunction(NATIVE.fetchNativeAppStart).mockResolvedValue(null);

      const actualEvent = await processEvent(getMinimalTransactionEvent());
      expect(actualEvent).toStrictEqual(getMinimalTransactionEvent());
      expect(NATIVE.fetchNativeAppStart).toHaveBeenCalledTimes(1);
    });

    it('Sets appStartDataFlushed when native returns null to prevent wasteful retries', async () => {
      mockFunction(NATIVE.fetchNativeAppStart).mockResolvedValue(null);

      const integration = appStartIntegration();
      const client = new TestClient(getDefaultTestClientOptions());

      const firstEvent = getMinimalTransactionEvent();
      (integration as AppStartIntegrationTest).setFirstStartedActiveRootSpanId(firstEvent.contexts?.trace?.span_id);

      await integration.processEvent(firstEvent, {}, client);
      expect(firstEvent.measurements).toBeUndefined();

      // Second transaction should be skipped (appStartDataFlushed = true)
      mockAppStart({ cold: true });
      const secondEvent = getMinimalTransactionEvent();
      secondEvent.contexts!.trace!.span_id = '456';
      (integration as AppStartIntegrationTest).setFirstStartedActiveRootSpanId(secondEvent.contexts?.trace?.span_id);

      const actualSecondEvent = await integration.processEvent(secondEvent, {}, client);
      expect((actualSecondEvent as TransactionEvent).measurements).toBeUndefined();
      // fetchNativeAppStart should only be called once — the second event was skipped
      expect(NATIVE.fetchNativeAppStart).toHaveBeenCalledTimes(1);
    });

    it('Sets appStartDataFlushed when has_fetched is true to prevent wasteful retries', async () => {
      mockFunction(NATIVE.fetchNativeAppStart).mockResolvedValue({
        type: 'cold',
        has_fetched: true,
        spans: [],
      });

      const integration = appStartIntegration();
      const client = new TestClient(getDefaultTestClientOptions());

      const firstEvent = getMinimalTransactionEvent();
      (integration as AppStartIntegrationTest).setFirstStartedActiveRootSpanId(firstEvent.contexts?.trace?.span_id);

      await integration.processEvent(firstEvent, {}, client);

      // Second transaction should be skipped (appStartDataFlushed = true)
      mockAppStart({ cold: true });
      const secondEvent = getMinimalTransactionEvent();
      secondEvent.contexts!.trace!.span_id = '456';
      (integration as AppStartIntegrationTest).setFirstStartedActiveRootSpanId(secondEvent.contexts?.trace?.span_id);

      const actualSecondEvent = await integration.processEvent(secondEvent, {}, client);
      expect((actualSecondEvent as TransactionEvent).measurements).toBeUndefined();
    });

    it('Sets appStartDataFlushed when app start end timestamp is before app start timestamp', async () => {
      mockAppStart({ cold: true, appStartEndTimestampMs: Date.now() - 1000 });

      const integration = appStartIntegration();
      const client = new TestClient(getDefaultTestClientOptions());

      const firstEvent = getMinimalTransactionEvent();
      (integration as AppStartIntegrationTest).setFirstStartedActiveRootSpanId(firstEvent.contexts?.trace?.span_id);

      await integration.processEvent(firstEvent, {}, client);
      expect(firstEvent.measurements).toBeUndefined();

      // Second transaction should be skipped (appStartDataFlushed = true)
      mockAppStart({ cold: true });
      const secondEvent = getMinimalTransactionEvent();
      secondEvent.contexts!.trace!.span_id = '456';
      (integration as AppStartIntegrationTest).setFirstStartedActiveRootSpanId(secondEvent.contexts?.trace?.span_id);

      const actualSecondEvent = await integration.processEvent(secondEvent, {}, client);
      expect((actualSecondEvent as TransactionEvent).measurements).toBeUndefined();
    });
  });
});

describe('Extended App Start', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockReactNativeBundleExecutionStartTimestamp();
    getCurrentScope().clear();
    getIsolationScope().clear();
    getGlobalScope().clear();
    _clearAppStartEndData();
    _clearRootComponentCreationTimestampMs();
  });

  afterEach(() => {
    clearReactNativeBundleExecutionStartTimestamp();
    _clearAppStartEndData();
    _clearRootComponentCreationTimestampMs();
  });

  const setupStandaloneIntegration = (
    standalone = true,
  ): { integration: AppStartIntegrationTest; client: TestClient } => {
    const integration = appStartIntegration({ standalone }) as AppStartIntegrationTest;
    const client = new TestClient({
      ...getDefaultTestClientOptions(),
      enableAppStartTracking: true,
      tracesSampleRate: 1.0,
    });
    setCurrentClient(client);
    integration.setup(client);
    return { integration, client };
  };

  it.each([
    ['_extendAppStart', (): void => _extendAppStart()],
    ['_getExtendedAppStartSpan', (): void => void _getExtendedAppStartSpan()],
    ['_finishExtendedAppStart', async (): Promise<void> => _finishExtendedAppStart()],
  ])('registers the ExtendedAppStart feature marker via %s', async (_name, call) => {
    const { client } = setupStandaloneIntegration();
    expect(client.getIntegrationByName('ExtendedAppStart')).toBeUndefined();

    await call();

    expect(client.getIntegrationByName('ExtendedAppStart')).toEqual({ name: 'ExtendedAppStart' });
  });

  it('creates an extended app start span and finalizes it with a measurement on finish', async () => {
    mockAppStart({ cold: true });
    const { integration, client } = setupStandaloneIntegration();

    integration.extendAppStart();
    const extendedSpan = integration.getExtendedAppStartSpan();
    expect(spanToJSON(extendedSpan).op).toBe(APP_START_EXTENDED_OP);

    const child = startInactiveSpan({ parentSpan: extendedSpan, op: 'app.init', name: 'load config' });
    child.end();

    await integration.finishExtendedAppStart();

    const event = client.event as TransactionEvent;
    expect(event?.contexts?.trace?.op).toBe(APP_START_OP);
    expect(event?.contexts?.trace?.data?.[SEMANTIC_ATTRIBUTE_APP_VITALS_START_VALUE]).toBeDefined();

    const extended = event?.spans?.find(s => s.op === APP_START_EXTENDED_OP);
    expect(extended).toBeDefined();
    const childSpan = event?.spans?.find(s => s.description === 'load config');
    expect(childSpan).toBeDefined();
    expect(childSpan?.parent_span_id).toBe(extended?.span_id);
  });

  it('copies app start vitals onto the extended span, user children, and nested descendants', async () => {
    mockAppStart({ cold: true });
    const screenSpy = jest
      .spyOn(ReactNativeTracing, 'getCurrentReactNativeTracingIntegration')
      .mockReturnValue({ state: { currentRoute: 'HomeScreen' } } as ReturnType<
        typeof ReactNativeTracing.getCurrentReactNativeTracingIntegration
      >);
    const { integration, client } = setupStandaloneIntegration();

    try {
      integration.extendAppStart();
      const extendedSpan = integration.getExtendedAppStartSpan();
      const child = startInactiveSpan({ parentSpan: extendedSpan, op: 'app.init', name: 'load config' });
      const grandchild = startInactiveSpan({ parentSpan: child, op: 'app.init', name: 'parse flags' });
      grandchild.end();
      child.end();

      await integration.finishExtendedAppStart();

      const event = client.event as TransactionEvent;
      expect(event?.contexts?.trace?.data?.[SEMANTIC_ATTRIBUTE_APP_VITALS_START_TYPE]).toBe('cold');
      expect(event?.contexts?.trace?.data?.[SEMANTIC_ATTRIBUTE_APP_VITALS_START_SCREEN]).toBe('HomeScreen');
      expectStandaloneChildrenHaveAppStartVitals(event, { type: 'cold', screen: 'HomeScreen' });

      const extended = event?.spans?.find(s => s.op === APP_START_EXTENDED_OP);
      const childSpan = event?.spans?.find(s => s.description === 'load config');
      const grandchildSpan = event?.spans?.find(s => s.description === 'parse flags');
      expect(extended).toBeDefined();
      expect(childSpan).toBeDefined();
      expect(grandchildSpan).toBeDefined();
      expect(grandchildSpan?.parent_span_id).toBe(childSpan?.span_id);
    } finally {
      screenSpy.mockRestore();
    }
  });

  it('trims the transaction end to the last child span', async () => {
    const [timeOriginMilliseconds] = mockAppStart({ cold: true });
    const { integration, client } = setupStandaloneIntegration();

    integration.extendAppStart();
    const childEndSeconds = timeOriginMilliseconds / 1000 + 2; // 2s after the default app start end
    const child = startInactiveSpan({
      parentSpan: integration.getExtendedAppStartSpan(),
      op: 'app.init',
      name: 'late',
    });
    child.end(childEndSeconds);

    await integration.finishExtendedAppStart();

    const event = client.event as TransactionEvent;
    expect(event?.timestamp).toBeCloseTo(childEndSeconds, 1);
  });

  it('emits appStartEnd with the extended end', async () => {
    mockAppStart({ cold: true });
    const { integration, client } = setupStandaloneIntegration();
    const onAppStartEnd = jest.fn();
    client.on('appStartEnd', onAppStartEnd);

    integration.extendAppStart();
    const child = startInactiveSpan({
      parentSpan: integration.getExtendedAppStartSpan(),
      op: 'app.init',
      name: 'work',
    });
    child.end();
    await integration.finishExtendedAppStart();

    expect(onAppStartEnd).toHaveBeenCalledTimes(1);
    expect(onAppStartEnd.mock.calls[0]?.[0]).toBeCloseTo((spanToJSON(child).timestamp as number) * 1000, -1);
  });

  it('trims the end to the last child, not the finishExtendedAppStart() call time', async () => {
    mockAppStart({ cold: true });
    const { integration, client } = setupStandaloneIntegration();

    integration.extendAppStart();
    const child = startInactiveSpan({
      parentSpan: integration.getExtendedAppStartSpan(),
      op: 'app.init',
      name: 'work',
    });
    child.end();
    const childEndSeconds = spanToJSON(child).timestamp as number;

    // A gap between the last child finishing and the app declaring itself ready.
    await new Promise(resolve => setTimeout(resolve, 100));
    await integration.finishExtendedAppStart();

    const event = client.event as TransactionEvent;
    // The transaction (and the wrapper span) end at the last child, not ~100ms later at finish().
    expect(event?.timestamp).toBeCloseTo(childEndSeconds, 2);
    const wrapper = event?.spans?.find(s => s.op === APP_START_EXTENDED_OP);
    expect(wrapper?.timestamp).toBeCloseTo(childEndSeconds, 2);
  });

  it('getExtendedAppStartSpan returns a no-op span when not extending', () => {
    mockAppStart({ cold: true });
    const { integration } = setupStandaloneIntegration();
    expect(integration.getExtendedAppStartSpan().isRecording()).toBe(false);
  });

  it('extendAppStart is a no-op when standalone tracing is disabled', () => {
    mockAppStart({ cold: true });
    const { integration } = setupStandaloneIntegration(false);
    integration.extendAppStart();
    expect(integration.getExtendedAppStartSpan().isRecording()).toBe(false);
  });

  it('extendAppStart is first-wins on repeat calls', () => {
    mockAppStart({ cold: true });
    const { integration } = setupStandaloneIntegration();
    integration.extendAppStart();
    const first = integration.getExtendedAppStartSpan();
    integration.extendAppStart();
    expect(integration.getExtendedAppStartSpan()).toBe(first);
  });

  it('finishExtendedAppStart is a no-op when there is no extension', async () => {
    mockAppStart({ cold: true });
    const { integration, client } = setupStandaloneIntegration();
    await integration.finishExtendedAppStart();
    expect(client.event).toBeUndefined();
  });

  it('finishExtendedAppStart only finalizes once', async () => {
    mockAppStart({ cold: true });
    const { integration, client } = setupStandaloneIntegration();
    integration.extendAppStart();

    await integration.finishExtendedAppStart();
    expect(client.eventQueue.length).toBe(1);

    await integration.finishExtendedAppStart();
    expect(client.eventQueue.length).toBe(1);
  });

  it('finalizes without a measurement when the deadline is reached', async () => {
    jest.useFakeTimers();
    mockAppStart({ cold: true });
    const { integration, client } = setupStandaloneIntegration();

    integration.extendAppStart();
    // Deadline fires (finishExtendedAppStart never called).
    jest.advanceTimersByTime(30_000);
    jest.useRealTimers();
    await new Promise(resolve => setTimeout(resolve, 50));

    expect(client.eventQueue.length).toBe(1);
    const event = client.eventQueue[0] as TransactionEvent;
    expect(event?.contexts?.trace?.op).toBe(APP_START_OP);
    expect(event?.contexts?.trace?.data?.[SEMANTIC_ATTRIBUTE_APP_VITALS_START_VALUE]).toBeUndefined();
    expect(event?.contexts?.trace?.data).not.toHaveProperty(SEMANTIC_ATTRIBUTE_APP_VITALS_START_TYPE);
    expect(event?.contexts?.trace?.data).not.toHaveProperty(SEMANTIC_ATTRIBUTE_APP_VITALS_START_SCREEN);
    expectStandaloneChildrenHaveAppStartVitals(event, {});
  });

  it('does not claim the run when the standalone transaction is not recording (falls back to normal capture)', async () => {
    const [timeOriginMilliseconds] = mockAppStart({ cold: true });
    mockFunction(timestampInSeconds).mockReturnValue(timeOriginMilliseconds / 1000);

    const integration = appStartIntegration({ standalone: true }) as AppStartIntegrationTest;
    const noTracingClient = new TestClient({
      ...getDefaultTestClientOptions(),
      enableAppStartTracking: true,
      tracesSampleRate: undefined, // tracing disabled => startInactiveSpan returns SentryNonRecordingSpan
    });
    setCurrentClient(noTracingClient);
    integration.setup(noTracingClient);
    noTracingClient.addIntegration(integration);

    // Tracing disabled: extend cannot open a recording transaction, so it must not claim the run.
    integration.extendAppStart();
    expect(integration.getExtendedAppStartSpan().isRecording()).toBe(false);

    // The normal capture path is not blocked by a claimed-run guard: it proceeds past the per-run
    // dedup check (logs "tracking standalone root span") rather than bailing "already captured".
    const logSpy = jest.spyOn(debug, 'log');
    await integration.captureStandaloneAppStart();
    expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('already captured for this app run'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('tracking standalone root span'));
  });

  it('drops an in-progress extension on runApplication remount and lets the new run capture', async () => {
    const { mockedOnRunApplication } = mockAppRegistryIntegration();
    mockAppStart({ cold: true });
    const { integration, client } = setupStandaloneIntegration();
    integration.afterAllSetup(client); // registers the onRunApplication callback

    integration.extendAppStart();
    expect(integration.getExtendedAppStartSpan().isRecording()).toBe(true);

    // Remount before finishExtendedAppStart()/deadline: the interrupted extension is dropped
    // (never sent) and state is reset — no orphan, no send.
    const runApplicationCallback = mockedOnRunApplication.mock.calls[0][0];
    runApplicationCallback();
    expect(integration.getExtendedAppStartSpan().isRecording()).toBe(false);
    expect(client.eventQueue.length).toBe(0);

    // The new run can still capture its own app start.
    _clearAppStartEndData();
    mockAppStart({ cold: true });
    await integration.captureStandaloneAppStart();
    expect(client.eventQueue.length).toBe(1);
    expect(client.eventQueue[0]?.contexts?.trace?.op).toBe(APP_START_OP);
  });

  it('discards a finish still in flight when a new run starts, without blocking the new run', async () => {
    const { mockedOnRunApplication } = mockAppRegistryIntegration();
    const [timeOriginMilliseconds, appStartTimeMilliseconds] = mockAppStart({ cold: true });
    mockFunction(timestampInSeconds).mockReturnValue(timeOriginMilliseconds / 1000);

    // Gate the native fetch so finishExtendedAppStart()'s finalize suspends inside attach.
    let releaseFetch: () => void = () => {};
    const gate = new Promise<void>(resolve => {
      releaseFetch = resolve;
    });
    const gatedResponse: NativeAppStartResponse = {
      type: 'cold',
      app_start_timestamp_ms: appStartTimeMilliseconds,
      has_fetched: false,
      spans: [],
    };
    mockFunction(NATIVE.fetchNativeAppStart).mockReturnValue(gate.then(() => gatedResponse));

    const { integration, client } = setupStandaloneIntegration();
    integration.afterAllSetup(client);

    integration.extendAppStart();
    const finishPromise = integration.finishExtendedAppStart(); // suspends at the gated native fetch

    // A new app run starts while the finalize is suspended awaiting native data.
    const runApplicationCallback = mockedOnRunApplication.mock.calls[0][0];
    runApplicationCallback();

    // Releasing the fetch: the stale finalize must bail without sending or corrupting shared state.
    releaseFetch();
    await finishPromise;
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(client.eventQueue.length).toBe(0);

    // The new run captures its own app start — appStartDataFlushed was not left stuck at true.
    _clearAppStartEndData();
    const [newTimeOriginMs, newAppStartMs] = mockAppStart({ cold: true });
    mockFunction(timestampInSeconds).mockReturnValue(newTimeOriginMs / 1000);
    mockFunction(NATIVE.fetchNativeAppStart).mockResolvedValue({
      type: 'cold',
      app_start_timestamp_ms: newAppStartMs,
      has_fetched: false,
      spans: [],
    });
    await integration.captureStandaloneAppStart();
    expect(client.eventQueue.length).toBe(1);
  });

  it('does not send a stale transaction when a new run starts during the frames-delay await', async () => {
    const { mockedOnRunApplication } = mockAppRegistryIntegration();
    const [timeOriginMilliseconds, appStartTimeMilliseconds] = mockAppStart({ cold: true });
    mockFunction(timestampInSeconds).mockReturnValue(timeOriginMilliseconds / 1000);
    // endFrames present so attach reaches the second await (fetchNativeFramesDelay).
    _setAppStartEndData({
      timestampMs: timeOriginMilliseconds,
      endFrames: { totalFrames: 100, slowFrames: 1, frozenFrames: 0 },
    });

    // Gate the native fetch (first await) and the frames-delay fetch (second await) independently.
    let releaseNative: () => void = () => {};
    const nativeGate = new Promise<void>(resolve => {
      releaseNative = resolve;
    });
    mockFunction(NATIVE.fetchNativeAppStart).mockReturnValue(
      nativeGate.then(() => ({
        type: 'cold',
        app_start_timestamp_ms: appStartTimeMilliseconds,
        has_fetched: false,
        spans: [],
      })),
    );
    let releaseDelay: () => void = () => {};
    const delayGate = new Promise<void>(resolve => {
      releaseDelay = resolve;
    });
    mockFunction(NATIVE.fetchNativeFramesDelay).mockReturnValue(delayGate.then(() => 0.25));

    const { integration, client } = setupStandaloneIntegration();
    integration.afterAllSetup(client);

    integration.extendAppStart();
    const child = startInactiveSpan({ parentSpan: integration.getExtendedAppStartSpan(), op: 'app.init', name: 'x' });
    child.end();
    const finishPromise = integration.finishExtendedAppStart();

    // Let the first await pass the generation guard, then suspend at the frames-delay await.
    releaseNative();
    await new Promise(resolve => setTimeout(resolve, 10));

    // A new app run starts during the frames-delay await (after the first guard already passed).
    const runApplicationCallback = mockedOnRunApplication.mock.calls[0][0];
    runApplicationCallback();

    releaseDelay();
    await finishPromise;
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(client.eventQueue.length).toBe(0);
  });

  it('does not drop an extended app start whose extended duration exceeds the 60s cap', async () => {
    // The 60s sanity cap applies to the native app start window, not the (deadline-bounded)
    // extension — a short native start extended past a minute must still be sent.
    set__DEV__(false);
    const [timeOriginMilliseconds] = mockAppStart({ cold: true });
    const { integration, client } = setupStandaloneIntegration();

    integration.extendAppStart();
    const childEndSeconds = timeOriginMilliseconds / 1000 + 61; // extended total > 60s
    const child = startInactiveSpan({
      parentSpan: integration.getExtendedAppStartSpan(),
      op: 'app.init',
      name: 'very-late',
    });
    child.end(childEndSeconds);

    await integration.finishExtendedAppStart();
    set__DEV__(true);

    expect(client.eventQueue.length).toBe(1);
    const event = client.eventQueue[0] as TransactionEvent;
    expect(event?.contexts?.trace?.data?.[SEMANTIC_ATTRIBUTE_APP_VITALS_START_VALUE]).toBeDefined();
    expect(event?.timestamp).toBeCloseTo(childEndSeconds, 1);
  });

  it('uses the extended end even when app start end data was never recorded (no wrap()/appLoaded())', async () => {
    const [timeOriginMilliseconds] = mockAppStart({ cold: true });
    const { integration, client } = setupStandaloneIntegration();
    // Simulate no wrap()/appLoaded(): no recorded app start end, only the bundle start remains.
    _clearAppStartEndData();

    integration.extendAppStart();
    const childEndSeconds = timeOriginMilliseconds / 1000 + 3;
    const child = startInactiveSpan({
      parentSpan: integration.getExtendedAppStartSpan(),
      op: 'app.init',
      name: 'late',
    });
    child.end(childEndSeconds);

    await integration.finishExtendedAppStart();

    // The transaction end reflects the extension, not the bundle-start fallback.
    expect(client.eventQueue.length).toBe(1);
    const event = client.eventQueue[0] as TransactionEvent;
    expect(event?.timestamp).toBeCloseTo(childEndSeconds, 1);
    expect(event?.contexts?.trace?.data?.[SEMANTIC_ATTRIBUTE_APP_VITALS_START_VALUE]).toBeDefined();
  });
});

describe('appLoaded() API', () => {
  let client: TestClient;

  beforeEach(() => {
    jest.clearAllMocks();
    _clearAppStartEndData();
    _clearRootComponentCreationTimestampMs();
    mockReactNativeBundleExecutionStartTimestamp();
    client = new TestClient({
      ...getDefaultTestClientOptions(),
      enableAppStartTracking: true,
      tracesSampleRate: 1.0,
    });
    setCurrentClient(client);
    client.init();
  });

  afterEach(() => {
    clearReactNativeBundleExecutionStartTimestamp();
    _clearAppStartEndData();
    _clearRootComponentCreationTimestampMs();
  });

  function makeIntegration(): AppStartIntegrationTest {
    const integration = appStartIntegration({ standalone: false }) as AppStartIntegrationTest;
    integration.setup(client);
    integration.afterAllSetup(client);
    return integration;
  }

  it('registers the AppLoaded feature marker on first call', async () => {
    expect(client.getIntegrationByName('AppLoaded')).toBeUndefined();

    await _appLoaded();

    expect(client.getIntegrationByName('AppLoaded')).toEqual({ name: 'AppLoaded' });
  });

  it('sets the app start end timestamp and marks it as manual', async () => {
    const appLoadedTimeSeconds = Date.now() / 1000;
    mockFunction(timestampInSeconds).mockReturnValue(appLoadedTimeSeconds);

    await _appLoaded();

    const appStartTimeMilliseconds = appLoadedTimeSeconds * 1000 - 3000;
    mockFunction(NATIVE.fetchNativeAppStart).mockResolvedValue({
      type: 'cold' as const,
      app_start_timestamp_ms: appStartTimeMilliseconds,
      has_fetched: false,
      spans: [],
    });

    const integration = makeIntegration();
    integration.setFirstStartedActiveRootSpanId('test-span-id');

    const event: TransactionEvent = {
      type: 'transaction',
      start_timestamp: Date.now() / 1000,
      timestamp: Date.now() / 1000 + 1,
      contexts: { trace: { span_id: 'test-span-id', trace_id: 'trace123' } },
    };

    const processed = (await integration.processEvent(event, {}, client)) as TransactionEvent;
    const appStartSpan = processed.spans?.find(s => s.op === APP_START_COLD_OP);

    expect(appStartSpan).toBeDefined();
    expect(appStartSpan?.timestamp).toBeCloseTo(appLoadedTimeSeconds, 1);
    expect(appStartSpan?.origin).toBe(SPAN_ORIGIN_MANUAL_APP_START);
  });

  it('ignores subsequent calls after first invocation', async () => {
    const warnSpy = jest.spyOn(debug, 'warn');

    await _appLoaded();
    await _appLoaded();

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('already called'));
  });

  it('overrides auto-detected timestamp when called after _captureAppStart', async () => {
    const now = Date.now();
    const autoTimeSeconds = now / 1000;
    const manualTimeSeconds = now / 1000 + 0.5;
    const appStartTimeMilliseconds = now - 3000;

    mockFunction(timestampInSeconds).mockReturnValueOnce(autoTimeSeconds);
    await _captureAppStart({ isManual: false });

    mockFunction(timestampInSeconds).mockReturnValueOnce(manualTimeSeconds);
    await _appLoaded();

    mockFunction(NATIVE.fetchNativeAppStart).mockResolvedValue({
      type: 'cold' as const,
      app_start_timestamp_ms: appStartTimeMilliseconds,
      has_fetched: false,
      spans: [],
    });

    const integration = makeIntegration();
    integration.setFirstStartedActiveRootSpanId('span-override');

    const event: TransactionEvent = {
      type: 'transaction',
      start_timestamp: now / 1000,
      timestamp: now / 1000 + 2,
      contexts: { trace: { span_id: 'span-override', trace_id: 'trace' } },
    };

    const processed = (await integration.processEvent(event, {}, client)) as TransactionEvent;
    const appStartSpan = processed.spans?.find(s => s.op === APP_START_COLD_OP);
    expect(appStartSpan?.timestamp).toBeCloseTo(manualTimeSeconds, 1);
  });

  it('emits appStartEnd once with the appLoaded() end after an auto capture', async () => {
    const now = Date.now();
    const manualTimeSeconds = now / 1000 + 0.5;
    const onAppStartEnd = jest.fn();
    client.on('appStartEnd', onAppStartEnd);

    mockFunction(timestampInSeconds).mockReturnValueOnce(now / 1000);
    await _captureAppStart({ isManual: false });
    mockFunction(timestampInSeconds).mockReturnValueOnce(manualTimeSeconds);
    await _appLoaded();

    expect(onAppStartEnd).not.toHaveBeenCalled();

    mockFunction(NATIVE.fetchNativeAppStart).mockResolvedValue({
      type: 'cold' as const,
      app_start_timestamp_ms: now - 3000,
      has_fetched: false,
      spans: [],
    });
    const integration = makeIntegration();
    integration.setFirstStartedActiveRootSpanId('span-hook');
    await integration.processEvent(
      {
        type: 'transaction',
        start_timestamp: now / 1000,
        timestamp: now / 1000 + 2,
        contexts: { trace: { span_id: 'span-hook', trace_id: 'trace' } },
      },
      {},
      client,
    );

    expect(onAppStartEnd).toHaveBeenCalledTimes(1);
    expect(onAppStartEnd.mock.calls[0]?.[0]).toBeCloseTo(manualTimeSeconds * 1000, -1);
  });

  it('emits appStartEnd with the bundle start when the app records no app start end', async () => {
    const now = Date.now();
    const onAppStartEnd = jest.fn();
    client.on('appStartEnd', onAppStartEnd);

    mockFunction(NATIVE.fetchNativeAppStart).mockResolvedValue({
      type: 'cold' as const,
      app_start_timestamp_ms: now - 3000,
      has_fetched: false,
      spans: [],
    });
    const integration = makeIntegration();
    integration.setFirstStartedActiveRootSpanId('span-bundle');
    await integration.processEvent(
      {
        type: 'transaction',
        start_timestamp: now / 1000,
        timestamp: now / 1000 + 2,
        contexts: { trace: { span_id: 'span-bundle', trace_id: 'trace' } },
      },
      {},
      client,
    );

    expect(onAppStartEnd).toHaveBeenCalledWith(now - 100 + 50);
  });

  describe('with an unsampled first root span', () => {
    let unsampledClient: TestClient;
    let onAppStartEnd: jest.Mock;

    beforeEach(() => {
      unsampledClient = new TestClient({
        ...getDefaultTestClientOptions(),
        enableAppStartTracking: true,
        tracesSampleRate: 0,
      });
      setCurrentClient(unsampledClient);
      unsampledClient.init();
      unsampledClient.addIntegration(appStartIntegration({ standalone: false }));
      onAppStartEnd = jest.fn();
      unsampledClient.on('appStartEnd', onAppStartEnd);
      _setAppStartEndData({ timestampMs: 1_000, endFrames: null });
    });

    it('emits the appLoaded() end after the fallback end', async () => {
      startInactiveSpan({ name: 'Home', forceTransaction: true }).end();
      mockFunction(timestampInSeconds).mockReturnValueOnce(2);
      await _appLoaded();

      expect(onAppStartEnd.mock.calls).toEqual([[1_000], [2_000]]);
    });

    it('does not emit on appLoaded() before the fallback end', async () => {
      mockFunction(timestampInSeconds).mockReturnValueOnce(2);
      await _appLoaded();

      expect(onAppStartEnd).not.toHaveBeenCalled();
    });
  });

  it('emits appStartEnd with the recorded end when the native app start data is missing', async () => {
    const now = Date.now();
    const onAppStartEnd = jest.fn();
    client.on('appStartEnd', onAppStartEnd);
    _setAppStartEndData({ timestampMs: now - 1000, endFrames: null });

    mockFunction(NATIVE.fetchNativeAppStart).mockResolvedValue(null);
    const integration = makeIntegration();
    integration.setFirstStartedActiveRootSpanId('span-missing');
    await integration.processEvent(
      {
        type: 'transaction',
        start_timestamp: now / 1000,
        timestamp: now / 1000 + 2,
        contexts: { trace: { span_id: 'span-missing', trace_id: 'trace' } },
      },
      {},
      client,
    );

    expect(onAppStartEnd).toHaveBeenCalledTimes(1);
    expect(onAppStartEnd).toHaveBeenCalledWith(now - 1000);
  });

  it('emits appStartEnd once with the recorded end when the first root spans are not sampled', () => {
    const unsampledClient = new TestClient({
      ...getDefaultTestClientOptions(),
      enableAppStartTracking: true,
      tracesSampleRate: 0,
    });
    setCurrentClient(unsampledClient);
    unsampledClient.init();
    appStartIntegration({ standalone: false }).setup?.(unsampledClient);
    const onAppStartEnd = jest.fn();
    unsampledClient.on('appStartEnd', onAppStartEnd);
    _setAppStartEndData({ timestampMs: 1_000, endFrames: null });

    startInactiveSpan({ name: 'Home', forceTransaction: true }).end();
    startInactiveSpan({ name: 'Settings', forceTransaction: true }).end();

    expect(onAppStartEnd).toHaveBeenCalledTimes(1);
    expect(onAppStartEnd).toHaveBeenCalledWith(1_000);
  });

  it('prevents auto-capture from overriding when called before _captureAppStart', async () => {
    await _appLoaded();

    const logSpy = jest.spyOn(debug, 'log');
    await _captureAppStart({ isManual: false });

    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Skipping auto app start capture'));
  });

  it('warns and is a no-op when called before Sentry.init', async () => {
    const warnSpy = jest.spyOn(debug, 'warn');
    getCurrentScope().setClient(undefined);
    getGlobalScope().setClient(undefined);
    getIsolationScope().setClient(undefined);

    await _appLoaded();

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('before Sentry.init'));

    setCurrentClient(client);
  });

  it('does not block auto-capture when called before Sentry.init', async () => {
    // Simulate appLoaded() called before init — should NOT set the flag
    getCurrentScope().setClient(undefined);
    getGlobalScope().setClient(undefined);
    getIsolationScope().setClient(undefined);

    await _appLoaded();

    setCurrentClient(client);

    // Auto-capture should still work because the flag was not set
    const autoTimeSeconds = Date.now() / 1000;
    mockFunction(timestampInSeconds).mockReturnValueOnce(autoTimeSeconds);
    await _captureAppStart({ isManual: false });

    const appStartTimeMilliseconds = autoTimeSeconds * 1000 - 3000;
    mockFunction(NATIVE.fetchNativeAppStart).mockResolvedValue({
      type: 'cold' as const,
      app_start_timestamp_ms: appStartTimeMilliseconds,
      has_fetched: false,
      spans: [],
    });

    const integration = makeIntegration();
    integration.setFirstStartedActiveRootSpanId('span-after-init');

    const event: TransactionEvent = {
      type: 'transaction',
      start_timestamp: autoTimeSeconds,
      timestamp: autoTimeSeconds + 2,
      contexts: { trace: { span_id: 'span-after-init', trace_id: 'trace' } },
    };

    const processed = (await integration.processEvent(event, {}, client)) as TransactionEvent;
    const appStartSpan = processed.spans?.find(s => s.op === APP_START_COLD_OP);
    expect(appStartSpan).toBeDefined();
    expect(appStartSpan?.timestamp).toBeCloseTo(autoTimeSeconds, 1);
  });
});

describe('appLoaded() standalone mode', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    _clearAppStartEndData();
    _clearRootComponentCreationTimestampMs();
    mockReactNativeBundleExecutionStartTimestamp();
  });

  afterEach(() => {
    clearReactNativeBundleExecutionStartTimestamp();
    _clearAppStartEndData();
    _clearRootComponentCreationTimestampMs();
  });

  it('emits appStartEnd with the recorded end when the standalone transaction is not sampled', async () => {
    const integration = appStartIntegration({ standalone: true }) as AppStartIntegrationTest;
    const unsampledClient = new TestClient({
      ...getDefaultTestClientOptions(),
      enableAppStartTracking: true,
      tracesSampleRate: 0,
    });
    setCurrentClient(unsampledClient);
    integration.setup(unsampledClient);
    const onAppStartEnd = jest.fn();
    unsampledClient.on('appStartEnd', onAppStartEnd);
    _setAppStartEndData({ timestampMs: 1_000, endFrames: null });

    await integration.captureStandaloneAppStart();

    expect(onAppStartEnd).toHaveBeenCalledWith(1_000);
  });

  it('triggers standalone app start capture via appLoaded()', async () => {
    getCurrentScope().clear();
    getIsolationScope().clear();
    getGlobalScope().clear();

    const [, appStartTimeMilliseconds] = mockAppStart({ cold: true });

    const integration = appStartIntegration({ standalone: true }) as AppStartIntegrationTest;
    const standaloneClient = new TestClient({
      ...getDefaultTestClientOptions(),
      enableAppStartTracking: true,
      tracesSampleRate: 1.0,
    });
    setCurrentClient(standaloneClient);
    integration.setup(standaloneClient);
    standaloneClient.addIntegration(integration);

    const appLoadedTimeSeconds = Date.now() / 1000 + 0.5;
    mockFunction(timestampInSeconds).mockReturnValue(appLoadedTimeSeconds);

    await _appLoaded();
    // Flush async event processing triggered by scope.captureEvent
    await new Promise(resolve => setTimeout(resolve, 0));

    const actualEvent = standaloneClient.event;
    expect(actualEvent).toBeDefined();

    // Span V2: app start vitals and timing are on the root transaction.
    expect(actualEvent?.contexts?.trace?.op).toBe(APP_START_OP);
    expect(actualEvent?.contexts?.trace?.data?.[SEMANTIC_ATTRIBUTE_APP_VITALS_START_TYPE]).toBe('cold');
    expect(actualEvent?.timestamp).toBeCloseTo(appLoadedTimeSeconds, 1);
    expect(actualEvent?.start_timestamp).toBeCloseTo(appStartTimeMilliseconds / 1000, 1);
    expect(actualEvent?.contexts?.trace?.origin).toBe(SPAN_ORIGIN_MANUAL_APP_START);
  });

  it('overrides already-flushed standalone transaction when appLoaded() is called after auto-capture', async () => {
    getCurrentScope().clear();
    getIsolationScope().clear();
    getGlobalScope().clear();

    const [, appStartTimeMilliseconds] = mockAppStart({ cold: true });

    const integration = appStartIntegration({ standalone: true }) as AppStartIntegrationTest;
    const standaloneClient = new TestClient({
      ...getDefaultTestClientOptions(),
      enableAppStartTracking: true,
      tracesSampleRate: 1.0,
    });
    setCurrentClient(standaloneClient);
    integration.setup(standaloneClient);
    standaloneClient.addIntegration(integration);

    // Simulate auto-capture from ReactNativeProfiler (componentDidMount).
    // In standalone mode, auto-capture defers the send to give appLoaded() a chance.
    const autoTimeSeconds = Date.now() / 1000;
    mockFunction(timestampInSeconds).mockReturnValue(autoTimeSeconds);
    await _captureAppStart({ isManual: false });

    // No transaction sent yet — the standalone send is deferred
    expect(standaloneClient.eventQueue.length).toBe(0);

    // Now call appLoaded() with a later timestamp — this cancels the deferred
    // auto-capture send and sends only one transaction with the manual timestamp.
    const manualTimeSeconds = autoTimeSeconds + 2;
    mockFunction(timestampInSeconds).mockReturnValue(manualTimeSeconds);
    await _appLoaded();
    await new Promise(resolve => setTimeout(resolve, 0));

    // Only one transaction should be sent — the manual one
    expect(standaloneClient.eventQueue.length).toBe(1);
    const manualEvent = standaloneClient.eventQueue[0];
    expect(manualEvent?.contexts?.trace?.op).toBe(APP_START_OP);
    expect(manualEvent?.timestamp).toBeCloseTo(manualTimeSeconds, 1);
    expect(manualEvent?.start_timestamp).toBeCloseTo(appStartTimeMilliseconds / 1000, 1);
    expect(manualEvent?.contexts?.trace?.origin).toBe(SPAN_ORIGIN_MANUAL_APP_START);
  });

  it('sends deferred standalone transaction when appLoaded() is not called', async () => {
    jest.useFakeTimers();

    getCurrentScope().clear();
    getIsolationScope().clear();
    getGlobalScope().clear();

    const [, appStartTimeMilliseconds] = mockAppStart({ cold: true });

    const integration = appStartIntegration({ standalone: true }) as AppStartIntegrationTest;
    const standaloneClient = new TestClient({
      ...getDefaultTestClientOptions(),
      enableAppStartTracking: true,
      tracesSampleRate: 1.0,
    });
    setCurrentClient(standaloneClient);
    integration.setup(standaloneClient);
    standaloneClient.addIntegration(integration);

    const autoTimeSeconds = Date.now() / 1000;
    mockFunction(timestampInSeconds).mockReturnValue(autoTimeSeconds);
    await _captureAppStart({ isManual: false });

    // No transaction yet — deferred
    expect(standaloneClient.eventQueue.length).toBe(0);

    // Advance timers to fire the deferred send, then switch to real timers
    // so the async captureStandaloneAppStart() can complete naturally.
    jest.runAllTimers();
    jest.useRealTimers();
    // Flush async event processing (captureStandaloneAppStart has multiple await steps)
    await new Promise(resolve => setTimeout(resolve, 50));

    expect(standaloneClient.eventQueue.length).toBe(1);
    const autoEvent = standaloneClient.eventQueue[0];
    expect(autoEvent?.contexts?.trace?.op).toBe(APP_START_OP);
    expect(autoEvent?.timestamp).toBeCloseTo(autoTimeSeconds, 1);
    expect(autoEvent?.start_timestamp).toBeCloseTo(appStartTimeMilliseconds / 1000, 1);
  });

  it('does not send a second standalone transaction when appLoaded() arrives after the deferred auto-capture fired', async () => {
    jest.useFakeTimers();

    getCurrentScope().clear();
    getIsolationScope().clear();
    getGlobalScope().clear();

    mockAppStart({ cold: true });

    const integration = appStartIntegration({ standalone: true }) as AppStartIntegrationTest;
    const standaloneClient = new TestClient({
      ...getDefaultTestClientOptions(),
      enableAppStartTracking: true,
      tracesSampleRate: 1.0,
    });
    setCurrentClient(standaloneClient);
    integration.setup(standaloneClient);
    standaloneClient.addIntegration(integration);

    // Auto-capture defers the send.
    const autoTimeSeconds = Date.now() / 1000;
    mockFunction(timestampInSeconds).mockReturnValue(autoTimeSeconds);
    await _captureAppStart({ isManual: false });
    expect(standaloneClient.eventQueue.length).toBe(0);

    // The deferred macrotask fires first — transaction #1 is sent.
    jest.runAllTimers();
    jest.useRealTimers();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(standaloneClient.eventQueue.length).toBe(1);

    // appLoaded() arrives later (a separate macrotask). The cancel is a no-op since the deferred
    // already fired, so without the idempotency guard this would send a duplicate.
    await _appLoaded();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(standaloneClient.eventQueue.length).toBe(1);
  });

  it('does not send a second standalone transaction when appLoaded() races an in-flight capture', async () => {
    getCurrentScope().clear();
    getIsolationScope().clear();
    getGlobalScope().clear();
    // Reset module-level state so the test is hermetic (clears isAppLoadedManuallyInvoked so
    // appLoaded() actually runs its capture, and any leaked app start end data).
    _clearAppStartEndData();
    _clearRootComponentCreationTimestampMs();

    const [timeOriginMilliseconds, appStartTimeMilliseconds] = mockAppStart({ cold: true });
    // Pin the clock so appLoaded()'s app-start-end stays within bounds of the native app start.
    mockFunction(timestampInSeconds).mockReturnValue(timeOriginMilliseconds / 1000);

    // Gate the native app start fetch so the first capture stays in flight (suspended at an
    // await) while appLoaded() races in.
    let releaseFetch: () => void = () => {};
    const gate = new Promise<void>(resolve => {
      releaseFetch = resolve;
    });
    const gatedResponse: NativeAppStartResponse = {
      type: 'cold',
      app_start_timestamp_ms: appStartTimeMilliseconds,
      has_fetched: false,
      spans: [],
    };
    mockFunction(NATIVE.fetchNativeAppStart).mockReturnValue(gate.then(() => gatedResponse));

    const integration = appStartIntegration({ standalone: true }) as AppStartIntegrationTest;
    const standaloneClient = new TestClient({
      ...getDefaultTestClientOptions(),
      enableAppStartTracking: true,
      tracesSampleRate: 1.0,
    });
    setCurrentClient(standaloneClient);
    integration.setup(standaloneClient);
    standaloneClient.addIntegration(integration);

    // First capture starts and suspends awaiting the gated native fetch.
    const firstCapture = integration.captureStandaloneAppStart();
    // appLoaded() races in while the first capture is still in flight.
    const appLoadedCall = _appLoaded();

    // Flush microtasks/macrotasks: the racing appLoaded() capture must observe the in-flight
    // guard and bail. The first capture is still gated, so nothing has been sent yet.
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(standaloneClient.eventQueue.length).toBe(0);

    // Release the gate and let both calls settle — only the first capture sends.
    releaseFetch();
    await Promise.all([firstCapture, appLoadedCall]);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(standaloneClient.eventQueue.length).toBe(1);
  });

  it('captures once per run and re-captures for a new run after runApplication', async () => {
    getCurrentScope().clear();
    getIsolationScope().clear();
    getGlobalScope().clear();
    _clearAppStartEndData();
    _clearRootComponentCreationTimestampMs();

    const { mockedOnRunApplication } = mockAppRegistryIntegration();
    mockAppStart({ cold: true });

    const integration = appStartIntegration({ standalone: true }) as AppStartIntegrationTest;
    const standaloneClient = new TestClient({
      ...getDefaultTestClientOptions(),
      enableAppStartTracking: true,
      tracesSampleRate: 1.0,
    });
    setCurrentClient(standaloneClient);
    integration.setup(standaloneClient);
    integration.afterAllSetup(standaloneClient);

    // Run 1 captures the standalone transaction.
    await integration.captureStandaloneAppStart();
    expect(standaloneClient.event?.contexts?.trace?.op).toBe(APP_START_OP);

    // A second capture for the same run is skipped (at most one per run).
    standaloneClient.event = undefined;
    await integration.captureStandaloneAppStart();
    expect(standaloneClient.event).toBeUndefined();

    // runApplication marks a new app run and resets the guard.
    const runApplicationCallback = mockedOnRunApplication.mock.calls[0][0];
    runApplicationCallback();

    // Run 2 captures again.
    _clearAppStartEndData();
    mockAppStart({ cold: false });
    await integration.captureStandaloneAppStart();
    expect(standaloneClient.event?.contexts?.trace?.op).toBe(APP_START_OP);
  });

  it('allows auto-capture again after isAppLoadedManuallyInvoked is reset', async () => {
    getCurrentScope().clear();
    getIsolationScope().clear();
    getGlobalScope().clear();

    mockAppStart({ cold: true });

    const integration = appStartIntegration({ standalone: true }) as AppStartIntegrationTest;
    const standaloneClient = new TestClient({
      ...getDefaultTestClientOptions(),
      enableAppStartTracking: true,
      tracesSampleRate: 1.0,
    });
    setCurrentClient(standaloneClient);
    integration.setup(standaloneClient);
    standaloneClient.addIntegration(integration);

    // First app start: call appLoaded()
    const firstTimeSeconds = Date.now() / 1000;
    mockFunction(timestampInSeconds).mockReturnValue(firstTimeSeconds);
    await _appLoaded();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(standaloneClient.eventQueue.length).toBe(1);

    // Verify auto-capture is blocked while flag is set
    const logSpy = jest.spyOn(debug, 'log');
    await _captureAppStart({ isManual: false });
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Skipping auto app start capture'));

    // Simulate what onRunApplication does: reset flags for a new app start
    _clearAppStartEndData();
    mockAppStart({ cold: true });

    // Now auto-capture should work again
    logSpy.mockClear();
    const autoTimeSeconds = Date.now() / 1000 + 1;
    mockFunction(timestampInSeconds).mockReturnValue(autoTimeSeconds);
    await _captureAppStart({ isManual: false });

    const skippedCalls = logSpy.mock.calls.filter(
      call => typeof call[0] === 'string' && call[0].includes('Skipping auto app start capture'),
    );
    expect(skippedCalls.length).toBe(0);
  });
});

describe('Frame Data Integration', () => {
  it('attaches frame data to standalone cold app start span', async () => {
    const mockEndFrames = {
      totalFrames: 150,
      slowFrames: 5,
      frozenFrames: 2,
    };

    mockFunction(NATIVE.fetchNativeFrames).mockResolvedValue(mockEndFrames);

    mockAppStart({ cold: true });

    const actualEvent = await captureStandAloneAppStart();

    // Span V2: frame data lands on the root app start transaction span.
    expect(actualEvent!.contexts!.trace!.data).toEqual(
      expect.objectContaining({
        'frames.total': 150,
        'frames.slow': 5,
        'frames.frozen': 2,
        [SEMANTIC_ATTRIBUTE_SENTRY_OP]: APP_START_OP,
        [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: SPAN_ORIGIN_AUTO_APP_START,
      }),
    );
  });

  it('attaches frame data to standalone warm app start span', async () => {
    const mockEndFrames = {
      totalFrames: 200,
      slowFrames: 8,
      frozenFrames: 1,
    };

    mockFunction(NATIVE.fetchNativeFrames).mockResolvedValue(mockEndFrames);

    mockAppStart({ cold: false });

    const actualEvent = await captureStandAloneAppStart();

    expect(actualEvent!.contexts!.trace!.data).toEqual(
      expect.objectContaining({
        'frames.total': 200,
        'frames.slow': 8,
        'frames.frozen': 1,
        [SEMANTIC_ATTRIBUTE_SENTRY_OP]: APP_START_OP,
        [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: SPAN_ORIGIN_AUTO_APP_START,
      }),
    );
  });

  it('attaches frame data to attached cold app start span', async () => {
    const mockEndFrames = {
      totalFrames: 120,
      slowFrames: 3,
      frozenFrames: 0,
    };

    mockFunction(NATIVE.fetchNativeFrames).mockResolvedValue(mockEndFrames);

    mockAppStart({ cold: true });

    await _captureAppStart({ isManual: false });

    const actualEvent = await processEvent(getMinimalTransactionEvent());

    const appStartSpan = actualEvent!.spans!.find(({ description }) => description === 'Cold Start');

    expect(appStartSpan).toBeDefined();
    expect(appStartSpan!.data).toEqual(
      expect.objectContaining({
        'frames.total': 120,
        'frames.slow': 3,
        'frames.frozen': 0,
        [SEMANTIC_ATTRIBUTE_SENTRY_OP]: APP_START_COLD_OP,
        [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: SPAN_ORIGIN_AUTO_APP_START,
      }),
    );
  });

  it('attaches frame data to attached warm app start span', async () => {
    const mockEndFrames = {
      totalFrames: 180,
      slowFrames: 12,
      frozenFrames: 3,
    };

    mockFunction(NATIVE.fetchNativeFrames).mockResolvedValue(mockEndFrames);

    mockAppStart({ cold: false });

    await _captureAppStart({ isManual: false });

    const actualEvent = await processEvent(getMinimalTransactionEvent());

    const appStartSpan = actualEvent!.spans!.find(({ description }) => description === 'Warm Start');

    expect(appStartSpan).toBeDefined();
    expect(appStartSpan!.data).toEqual(
      expect.objectContaining({
        'frames.total': 180,
        'frames.slow': 12,
        'frames.frozen': 3,
        [SEMANTIC_ATTRIBUTE_SENTRY_OP]: APP_START_WARM_OP,
        [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: SPAN_ORIGIN_AUTO_APP_START,
      }),
    );
  });

  it('does not attach frame data when they are no frames', async () => {
    const mockEndFrames = {
      totalFrames: 0,
      slowFrames: 0,
      frozenFrames: 0,
    };

    mockFunction(NATIVE.fetchNativeFrames).mockResolvedValue(mockEndFrames);

    mockAppStart({ cold: true });

    await _captureAppStart({ isManual: false });

    const actualEvent = await processEvent(getMinimalTransactionEvent());

    const appStartSpan = actualEvent!.spans!.find(({ description }) => description === 'Cold Start');

    expect(appStartSpan).toBeDefined();
    expect(appStartSpan!.data).toEqual(
      expect.objectContaining({
        [SEMANTIC_ATTRIBUTE_SENTRY_OP]: APP_START_COLD_OP,
        [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: SPAN_ORIGIN_AUTO_APP_START,
      }),
    );

    expect(appStartSpan!.data).not.toHaveProperty('frames.total');
    expect(appStartSpan!.data).not.toHaveProperty('frames.slow');
    expect(appStartSpan!.data).not.toHaveProperty('frames.frozen');
  });

  it('does not attach frame data when native frames are not available', async () => {
    mockFunction(NATIVE.fetchNativeFrames).mockRejectedValue(new Error('Native frames not available'));

    mockAppStart({ cold: true });

    const actualEvent = await captureStandAloneAppStart();

    expect(actualEvent!.contexts!.trace!.data).toEqual(
      expect.objectContaining({
        [SEMANTIC_ATTRIBUTE_SENTRY_OP]: APP_START_OP,
        [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: SPAN_ORIGIN_AUTO_APP_START,
      }),
    );

    expect(actualEvent!.contexts!.trace!.data).not.toHaveProperty('frames.total');
    expect(actualEvent!.contexts!.trace!.data).not.toHaveProperty('frames.slow');
    expect(actualEvent!.contexts!.trace!.data).not.toHaveProperty('frames.frozen');
  });

  it('does not attach frame data when NATIVE is not enabled', async () => {
    const originalEnableNative = NATIVE.enableNative;
    (NATIVE as any).enableNative = false;

    try {
      mockAppStart({ cold: true });

      const actualEvent = await captureStandAloneAppStart();

      expect(actualEvent!.contexts!.trace!.data).toEqual(
        expect.objectContaining({
          [SEMANTIC_ATTRIBUTE_SENTRY_OP]: APP_START_OP,
          [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: SPAN_ORIGIN_AUTO_APP_START,
        }),
      );

      expect(actualEvent!.contexts!.trace!.data).not.toHaveProperty('frames.total');
      expect(actualEvent!.contexts!.trace!.data).not.toHaveProperty('frames.slow');
      expect(actualEvent!.contexts!.trace!.data).not.toHaveProperty('frames.frozen');
    } finally {
      (NATIVE as any).enableNative = originalEnableNative;
    }
  });

  it('attaches frames.delay to app start span', async () => {
    const mockEndFrames = {
      totalFrames: 150,
      slowFrames: 5,
      frozenFrames: 2,
    };

    mockFunction(NATIVE.fetchNativeFrames).mockResolvedValue(mockEndFrames);
    mockFunction(NATIVE.fetchNativeFramesDelay).mockResolvedValue(0.25);

    mockAppStart({ cold: true });

    const actualEvent = await captureStandAloneAppStart();

    expect(actualEvent!.contexts!.trace!.data).toEqual(
      expect.objectContaining({
        'frames.delay': 0.25,
      }),
    );
  });

  it('does not attach frames.delay when native returns null', async () => {
    const mockEndFrames = {
      totalFrames: 150,
      slowFrames: 5,
      frozenFrames: 2,
    };

    mockFunction(NATIVE.fetchNativeFrames).mockResolvedValue(mockEndFrames);
    mockFunction(NATIVE.fetchNativeFramesDelay).mockResolvedValue(null);

    mockAppStart({ cold: true });

    const actualEvent = await captureStandAloneAppStart();

    expect(actualEvent!.contexts!.trace!.data).not.toHaveProperty('frames.delay');
  });
});

function setupIntegration() {
  const client = new TestClient(getDefaultTestClientOptions());
  const integration = appStartIntegration();
  integration.afterAllSetup(client);

  return integration;
}

function processEventWithIntegration(integration: Integration, event: Event) {
  return integration.processEvent(event, {}, new TestClient(getDefaultTestClientOptions()));
}

function processEvent(event: Event): PromiseLike<Event | null> | Event | null {
  const integration = setupIntegration();
  (integration as AppStartIntegrationTest).setFirstStartedActiveRootSpanId(event.contexts?.trace?.span_id);
  return processEventWithIntegration(integration, event);
}

function expectStandaloneChildrenHaveAppStartVitals(
  event: Event | null | undefined,
  { type, screen }: { type?: string; screen?: string } = {},
): void {
  expect(event?.spans?.length).toBeGreaterThan(0);
  for (const span of event!.spans!) {
    if (type !== undefined) {
      expect(span.data?.[SEMANTIC_ATTRIBUTE_APP_VITALS_START_TYPE]).toBe(type);
    } else {
      expect(span.data).not.toHaveProperty(SEMANTIC_ATTRIBUTE_APP_VITALS_START_TYPE);
    }
    if (screen !== undefined) {
      expect(span.data?.[SEMANTIC_ATTRIBUTE_APP_VITALS_START_SCREEN]).toBe(screen);
    } else {
      expect(span.data).not.toHaveProperty(SEMANTIC_ATTRIBUTE_APP_VITALS_START_SCREEN);
    }
    expect(span.data).not.toHaveProperty(SEMANTIC_ATTRIBUTE_APP_VITALS_START_VALUE);
  }
}

async function captureStandAloneAppStart(): Promise<PromiseLike<Event | null> | Event | null> {
  getCurrentScope().clear();
  getIsolationScope().clear();
  getGlobalScope().clear();

  const integration = appStartIntegration({
    standalone: true,
  });
  const client = new TestClient({
    ...getDefaultTestClientOptions(),
    enableAppStartTracking: true,
    tracesSampleRate: 1.0,
  });
  setCurrentClient(client);
  integration.setup(client);
  await integration.captureStandaloneAppStart();

  return client.event;
}

function getMinimalTransactionEvent({
  startTimestampSeconds = 100,
}: {
  startTimestampSeconds?: number;
} = {}): TransactionEvent {
  return {
    type: 'transaction',
    start_timestamp: startTimestampSeconds,
    contexts: {
      trace: {
        op: 'test',
        span_id: '123',
        trace_id: '456',
      },
    },
    spans: [
      {
        start_timestamp: 100,
        timestamp: 200,
        op: 'test',
        description: 'Test',
        span_id: '123',
        trace_id: '456',
        data: {},
      },
    ],
  };
}

function expectEventWithAttachedColdAppStart({
  timeOriginMilliseconds,
  appStartTimeMilliseconds,
}: {
  timeOriginMilliseconds: number;
  appStartTimeMilliseconds: number;
}) {
  return expect.objectContaining<TransactionEvent>({
    type: 'transaction',
    start_timestamp: appStartTimeMilliseconds / 1000,
    contexts: expect.objectContaining({
      trace: expect.objectContaining({
        op: UI_LOAD,
        origin: SPAN_ORIGIN_AUTO_APP_START,
        data: expect.objectContaining({
          [SEMANTIC_ATTRIBUTE_SENTRY_OP]: UI_LOAD,
          [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: SPAN_ORIGIN_AUTO_APP_START,
        }),
      }),
    }),
    measurements: expect.objectContaining({
      [APP_START_COLD_MEASUREMENT]: {
        value: timeOriginMilliseconds - appStartTimeMilliseconds,
        unit: 'millisecond',
      },
    }),
    spans: expect.arrayContaining<SpanJSON>([
      {
        op: APP_START_COLD_OP,
        description: 'Cold Start',
        start_timestamp: appStartTimeMilliseconds / 1000,
        timestamp: expect.any(Number),
        trace_id: expect.any(String),
        span_id: expect.any(String),
        parent_span_id: '123',
        origin: SPAN_ORIGIN_AUTO_APP_START,
        status: 'ok',
        data: {
          [SEMANTIC_ATTRIBUTE_SENTRY_OP]: APP_START_COLD_OP,
          [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: SPAN_ORIGIN_AUTO_APP_START,
        },
      },
      {
        start_timestamp: 100,
        timestamp: 200,
        op: 'test',
        description: 'Test',
        span_id: '123',
        trace_id: '456',
        data: {},
      },
    ]),
  });
}

function expectEventWithAttachedWarmAppStart({
  timeOriginMilliseconds,
  appStartTimeMilliseconds,
  appStartDurationMilliseconds,
}: {
  timeOriginMilliseconds: number;
  appStartTimeMilliseconds: number;
  appStartDurationMilliseconds?: number;
}) {
  return expect.objectContaining<TransactionEvent>({
    type: 'transaction',
    start_timestamp: appStartTimeMilliseconds / 1000,
    contexts: expect.objectContaining({
      trace: expect.objectContaining({
        op: UI_LOAD,
        origin: SPAN_ORIGIN_AUTO_APP_START,
        data: expect.objectContaining({
          [SEMANTIC_ATTRIBUTE_SENTRY_OP]: UI_LOAD,
          [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: SPAN_ORIGIN_AUTO_APP_START,
        }),
      }),
    }),
    measurements: expect.objectContaining({
      [APP_START_WARM_MEASUREMENT]: {
        value: appStartDurationMilliseconds || timeOriginMilliseconds - appStartTimeMilliseconds,
        unit: 'millisecond',
      },
    }),
    spans: expect.arrayContaining<SpanJSON>([
      {
        op: APP_START_WARM_OP,
        description: 'Warm Start',
        start_timestamp: appStartTimeMilliseconds / 1000,
        timestamp: expect.any(Number),
        trace_id: expect.any(String),
        span_id: expect.any(String),
        parent_span_id: '123',
        origin: SPAN_ORIGIN_AUTO_APP_START,
        status: 'ok',
        data: {
          [SEMANTIC_ATTRIBUTE_SENTRY_OP]: APP_START_WARM_OP,
          [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: SPAN_ORIGIN_AUTO_APP_START,
        },
      },
      {
        start_timestamp: 100,
        timestamp: 200,
        op: 'test',
        description: 'Test',
        span_id: '123',
        trace_id: '456',
        data: {},
      },
    ]),
  });
}

function expectEventWithStandaloneColdAppStart(
  _actualEvent: Event,
  {
    timeOriginMilliseconds,
    appStartTimeMilliseconds,
  }: {
    timeOriginMilliseconds: number;
    appStartTimeMilliseconds: number;
  },
) {
  // Span V2 / EAP encoding: the standalone `app.start` transaction carries the app start vitals
  // as attributes on the root span. No legacy `ui.load` op, per-type child span, or
  // `app_start_*` measurement is emitted.
  return expect.objectContaining<TransactionEvent>({
    type: 'transaction',
    start_timestamp: appStartTimeMilliseconds / 1000,
    contexts: expect.objectContaining({
      trace: expect.objectContaining({
        op: APP_START_OP,
        origin: SPAN_ORIGIN_AUTO_APP_START,
        data: expect.objectContaining({
          [SEMANTIC_ATTRIBUTE_SENTRY_OP]: APP_START_OP,
          [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: SPAN_ORIGIN_AUTO_APP_START,
          [SEMANTIC_ATTRIBUTE_APP_VITALS_START_VALUE]: timeOriginMilliseconds - appStartTimeMilliseconds,
          [SEMANTIC_ATTRIBUTE_APP_VITALS_START_TYPE]: 'cold',
        }),
      }),
    }),
  });
}

function expectEventWithStandaloneWarmAppStart(
  _actualEvent: Event,
  {
    timeOriginMilliseconds,
    appStartTimeMilliseconds,
    appStartDurationMilliseconds,
  }: {
    timeOriginMilliseconds: number;
    appStartTimeMilliseconds: number;
    appStartDurationMilliseconds?: number;
  },
) {
  return expect.objectContaining<TransactionEvent>({
    type: 'transaction',
    start_timestamp: appStartTimeMilliseconds / 1000,
    contexts: expect.objectContaining({
      trace: expect.objectContaining({
        op: APP_START_OP,
        origin: SPAN_ORIGIN_AUTO_APP_START,
        data: expect.objectContaining({
          [SEMANTIC_ATTRIBUTE_SENTRY_OP]: APP_START_OP,
          [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: SPAN_ORIGIN_AUTO_APP_START,
          [SEMANTIC_ATTRIBUTE_APP_VITALS_START_VALUE]:
            appStartDurationMilliseconds || timeOriginMilliseconds - appStartTimeMilliseconds,
          [SEMANTIC_ATTRIBUTE_APP_VITALS_START_TYPE]: 'warm',
        }),
      }),
    }),
  });
}

function mockAppStart({
  cold = false,
  has_fetched = false,
  enableNativeSpans = false,
  customNativeSpans = [],
  appStartEndTimestampMs = undefined,
}: {
  cold?: boolean;
  has_fetched?: boolean;
  enableNativeSpans?: boolean;
  customNativeSpans?: NativeAppStartResponse['spans'];
  appStartEndTimestampMs?: number;
} = {}) {
  const timeOriginMilliseconds = Date.now();
  const appStartTimeMilliseconds = timeOriginMilliseconds - 100;
  const mockAppStartResponse: NativeAppStartResponse = {
    type: cold ? 'cold' : 'warm',
    app_start_timestamp_ms: appStartTimeMilliseconds,
    has_fetched: has_fetched,
    spans: enableNativeSpans
      ? [
          {
            description: 'test native app start span',
            start_timestamp_ms: timeOriginMilliseconds - 100,
            end_timestamp_ms: timeOriginMilliseconds - 50,
          },
          ...customNativeSpans,
        ]
      : [],
  };

  _setAppStartEndData({
    timestampMs: appStartEndTimestampMs || timeOriginMilliseconds,
    endFrames: null,
  });
  mockFunction(getTimeOriginMilliseconds).mockReturnValue(timeOriginMilliseconds);
  mockFunction(NATIVE.fetchNativeAppStart).mockResolvedValue(mockAppStartResponse);

  return [timeOriginMilliseconds, appStartTimeMilliseconds];
}

function mockTooLongAppStart() {
  const timeOriginMilliseconds = Date.now();
  const appStartTimeMilliseconds = timeOriginMilliseconds - 65000;
  const mockAppStartResponse: NativeAppStartResponse = {
    type: 'warm',
    app_start_timestamp_ms: appStartTimeMilliseconds,
    has_fetched: false,
    spans: [],
  };

  _setAppStartEndData({
    timestampMs: timeOriginMilliseconds,
    endFrames: null,
  });
  mockFunction(getTimeOriginMilliseconds).mockReturnValue(timeOriginMilliseconds);
  mockFunction(NATIVE.fetchNativeAppStart).mockResolvedValue(mockAppStartResponse);

  return [timeOriginMilliseconds, appStartTimeMilliseconds];
}

function mockTooOldAppStart() {
  const timeOriginMilliseconds = Date.now();
  // Ensures app start is old (more than 1 minute before transaction start)
  const appStartTimeMilliseconds = timeOriginMilliseconds - 65000;
  const appStartEndTimestampMilliseconds = appStartTimeMilliseconds + 5000;
  const appStartDurationMilliseconds = appStartEndTimestampMilliseconds - appStartTimeMilliseconds;
  const mockAppStartResponse: NativeAppStartResponse = {
    type: 'warm',
    app_start_timestamp_ms: appStartTimeMilliseconds,
    has_fetched: false,
    spans: [],
  };

  // App start finish timestamp
  // App start length is 5 seconds
  _setAppStartEndData({
    timestampMs: appStartEndTimestampMilliseconds,
    endFrames: null,
  });
  mockFunction(getTimeOriginMilliseconds).mockReturnValue(timeOriginMilliseconds - 64000);
  mockFunction(NATIVE.fetchNativeAppStart).mockResolvedValue(mockAppStartResponse);
  // Transaction start timestamp
  mockFunction(timestampInSeconds).mockReturnValue(timeOriginMilliseconds / 1000 + 65);

  return [timeOriginMilliseconds, appStartTimeMilliseconds, appStartDurationMilliseconds];
}

/**
 * Mocks an app start followed by a first navigation that begins `gapMilliseconds` after the app
 * finished starting. Used to exercise the delayed-first-navigation branch, where the app start
 * measurement is still reported but the screen TTID/TTFD stays anchored to the navigation start.
 *
 * The app start itself is short (2s) and recent, so the existing age (60s) and duration (60s) guards
 * do not fire — the only discriminator is the gap between app start end and the navigation start.
 */
function mockAppStartWithFirstNavigationGap({
  cold = true,
  gapMilliseconds,
}: {
  cold?: boolean;
  gapMilliseconds: number;
}) {
  const appStartTimeMilliseconds = Date.now();
  const appStartEndTimestampMilliseconds = appStartTimeMilliseconds + 2000;
  const appStartDurationMilliseconds = appStartEndTimestampMilliseconds - appStartTimeMilliseconds;
  const navigationStartTimestampSeconds = (appStartEndTimestampMilliseconds + gapMilliseconds) / 1000;
  const mockAppStartResponse: NativeAppStartResponse = {
    type: cold ? 'cold' : 'warm',
    app_start_timestamp_ms: appStartTimeMilliseconds,
    has_fetched: false,
    spans: [],
  };

  _setAppStartEndData({
    timestampMs: appStartEndTimestampMilliseconds,
    endFrames: null,
  });
  mockFunction(getTimeOriginMilliseconds).mockReturnValue(appStartEndTimestampMilliseconds);
  mockFunction(NATIVE.fetchNativeAppStart).mockResolvedValue(mockAppStartResponse);

  return {
    appStartTimeMilliseconds,
    appStartEndTimestampMilliseconds,
    appStartDurationMilliseconds,
    navigationStartTimestampSeconds,
  };
}

/**
 * Mocks RN Bundle Start Module
 * `var __BUNDLE_START_TIME__=this.nativePerformanceNow?nativePerformanceNow():Date.now()`
 */
function mockReactNativeBundleExecutionStartTimestamp() {
  RN_GLOBAL_OBJ.nativePerformanceNow = () => 100; // monotonic clock like `performance.now()`
  RN_GLOBAL_OBJ.__BUNDLE_START_TIME__ = 50; // 50ms after time origin

  const currentTimeMilliseconds = Date.now();
  dateNowSpy = jest.spyOn(Date, 'now').mockImplementation(() => currentTimeMilliseconds);
}

/**
 * Removes mock added by mockReactNativeBundleExecutionStartTimestamp
 */
function clearReactNativeBundleExecutionStartTimestamp() {
  delete RN_GLOBAL_OBJ.nativePerformanceNow;
  delete RN_GLOBAL_OBJ.__BUNDLE_START_TIME__;

  if (dateNowSpy) {
    dateNowSpy.mockRestore();
  }
}

function set__DEV__(value: boolean) {
  Object.defineProperty(globalThis, '__DEV__', {
    value,
    writable: true,
  });
}
