import type { Envelope, Event, Metric } from '@sentry/core';

import {
  addBreadcrumb,
  captureMessage,
  createTransport,
  dedupeIntegration,
  getClient,
  resolvedSyncPromise,
  startIdleSpan,
  startInactiveSpan,
  startSpanManual,
  timestampInSeconds,
} from '@sentry/core';
import { AppState } from 'react-native';

import type { ReactNativeClient } from '../../src/js/client';
import type { LongTaskOptions } from '../../src/js/integrations/longTask';
import type { TestClient, TestClientOptions } from '../mocks/client';

import { longTaskIntegration } from '../../src/js/integrations/longTask';
import {
  _clearAppStartEndData,
  _setAppStartEndData,
  appStartIntegration,
} from '../../src/js/tracing/integrations/appStart';
import { RN_GLOBAL_OBJ } from '../../src/js/utils/worldwide';
import { setupTestClient } from '../mocks/client';

type Entry = { startTime: number; duration: number };
type EntriesCallback = (list: { getEntries: () => Entry[] }) => void;

class FakePerformanceObserver {
  public static supportedEntryTypes: ReadonlyArray<string> = ['longtask'];
  public static instances: FakePerformanceObserver[] = [];

  public observe = jest.fn();
  public takeRecords = jest.fn((): Entry[] => []);
  public disconnect = jest.fn();

  public constructor(public callback: EntriesCallback) {
    FakePerformanceObserver.instances.push(this);
  }

  public emit(...durations: number[]): void {
    this.emitEntries(...durations.map(duration => ({ startTime: 0, duration })));
  }

  public emitEntries(...entries: Entry[]): void {
    this.callback({ getEntries: () => entries });
  }
}

describe('longTaskIntegration', () => {
  let beforeSendMetric: jest.Mock<Metric, [Metric]>;

  const setup = (options?: LongTaskOptions, clientOptions?: Partial<TestClientOptions>): void => {
    setupTestClient({ beforeSendMetric, integrations: [longTaskIntegration(options)], ...clientOptions });
  };

  beforeEach(() => {
    beforeSendMetric = jest.fn(metric => metric);
    FakePerformanceObserver.supportedEntryTypes = ['longtask'];
    FakePerformanceObserver.instances = [];
    RN_GLOBAL_OBJ.PerformanceObserver = FakePerformanceObserver;
    RN_GLOBAL_OBJ.RN$Bridgeless = true;
  });

  afterEach(() => {
    getClient()?.close();
    delete RN_GLOBAL_OBJ.PerformanceObserver;
    RN_GLOBAL_OBJ.RN$Bridgeless = undefined;
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('observes buffered long tasks', () => {
    setup();

    expect(FakePerformanceObserver.instances).toHaveLength(1);
    expect(FakePerformanceObserver.instances[0]?.observe).toHaveBeenCalledWith({ type: 'longtask', buffered: true });
  });

  it('emits a duration metric for each long task at or above the default threshold of 200 ms', () => {
    setup();

    FakePerformanceObserver.instances[0]?.emit(199, 200, 350);

    expect(beforeSendMetric).toHaveBeenCalledTimes(2);
    expect(beforeSendMetric.mock.calls.map(([metric]) => metric)).toEqual([
      expect.objectContaining({
        name: 'react_native.long_task.duration',
        type: 'distribution',
        value: 200,
        unit: 'millisecond',
        attributes: expect.objectContaining({ 'sentry.origin': 'auto.react_native.long_task' }),
      }),
      expect.objectContaining({ name: 'react_native.long_task.duration', value: 350 }),
    ]);
  });

  it('uses a custom minDurationMs', () => {
    setup({ minDurationMs: 100 });

    FakePerformanceObserver.instances[0]?.emit(99, 100);

    expect(beforeSendMetric).toHaveBeenCalledTimes(1);
    expect(beforeSendMetric).toHaveBeenCalledWith(expect.objectContaining({ value: 100 }));
  });

  describe('sampleRate', () => {
    it('does not observe when the launch is not sampled', () => {
      jest.spyOn(Math, 'random').mockReturnValue(0.5);

      setup({ sampleRate: 0.5 });

      expect(FakePerformanceObserver.instances).toHaveLength(0);
    });

    it('observes when the launch is sampled', () => {
      jest.spyOn(Math, 'random').mockReturnValue(0.49);

      setup({ sampleRate: 0.5 });

      expect(FakePerformanceObserver.instances).toHaveLength(1);
    });

    it('does not observe when sampleRate is 0', () => {
      setup({ sampleRate: 0 });

      expect(FakePerformanceObserver.instances).toHaveLength(0);
    });
  });

  describe('when long tasks are not supported', () => {
    it('does nothing when PerformanceObserver is not defined', () => {
      delete RN_GLOBAL_OBJ.PerformanceObserver;

      expect(() => setup()).not.toThrow();
      expect(FakePerformanceObserver.instances).toHaveLength(0);
    });

    it('does nothing when longtask is not a supported entry type', () => {
      FakePerformanceObserver.supportedEntryTypes = ['mark', 'measure'];

      setup();

      expect(FakePerformanceObserver.instances).toHaveLength(0);
    });

    it('does nothing when supportedEntryTypes is missing', () => {
      // @ts-expect-error Simulates a runtime without the static property
      FakePerformanceObserver.supportedEntryTypes = undefined;

      setup();

      expect(FakePerformanceObserver.instances).toHaveLength(0);
    });
  });

  it('does not observe when metrics and spans are disabled', () => {
    setup(undefined, { enableMetrics: false });

    expect(FakePerformanceObserver.instances).toHaveLength(0);
  });

  it('does not emit metrics when metrics are disabled', () => {
    setup(undefined, { enableMetrics: false });

    FakePerformanceObserver.instances[0]?.emit(300);

    expect(beforeSendMetric).not.toHaveBeenCalled();
  });

  describe('spans', () => {
    const PERFORMANCE_NOW_MS = 100_000;
    /** The `timestampInSeconds()` value of `performance.now() === 0`. */
    let timeOriginSeconds: number;

    const setupWithSpans = (options?: LongTaskOptions, clientOptions?: Partial<TestClientOptions>): void =>
      setup({ spans: true, ...options }, clientOptions);

    const observer = (): FakePerformanceObserver => FakePerformanceObserver.instances[0]!;

    const at = (ms: number): number => timeOriginSeconds + ms / 1000;

    const sentTransaction = async (): Promise<Event | undefined> => {
      const client = getClient<TestClient>();
      await client?.flush();
      return client?.eventQueue.find(event => event.type === 'transaction');
    };

    const endTransaction = async (startMs: number, endMs: number): Promise<Event | undefined> => {
      startInactiveSpan({ name: 'Screen', forceTransaction: true, startTime: at(startMs) }).end(at(endMs));
      return sentTransaction();
    };

    const longTaskSpans = (event: Event | undefined): unknown[] =>
      event?.spans?.filter(span => span.op === 'ui.long-task') ?? [];

    beforeEach(() => {
      jest.spyOn(performance, 'now').mockReturnValue(PERFORMANCE_NOW_MS);
      jest.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
      timeOriginSeconds = timestampInSeconds() - PERFORMANCE_NOW_MS / 1000;
    });

    it('adds long tasks that overlap the transaction as ui.long-task child spans', async () => {
      setupWithSpans();
      observer().emitEntries(
        { startTime: 700, duration: 300 },
        { startTime: 900, duration: 300 },
        { startTime: 1_900, duration: 400 },
        { startTime: 2_000, duration: 300 },
      );

      const transaction = await endTransaction(1_000, 2_000);

      expect(longTaskSpans(transaction)).toEqual([
        expect.objectContaining({
          description: 'JS thread blocked',
          op: 'ui.long-task',
          origin: 'auto.ui.long_task',
          parent_span_id: transaction?.contexts?.trace?.span_id,
          start_timestamp: expect.closeTo(at(900), 6),
          timestamp: expect.closeTo(at(1_200), 6),
          data: expect.objectContaining({ 'thread.name': 'javascript' }),
        }),
        expect.objectContaining({
          start_timestamp: expect.closeTo(at(1_900), 6),
          timestamp: expect.closeTo(at(2_300), 6),
        }),
      ]);
    });

    it('adds the thread id of the transaction to the long task spans', async () => {
      setupWithSpans();
      observer().emitEntries({ startTime: 1_200, duration: 300 });

      startInactiveSpan({
        name: 'Screen',
        forceTransaction: true,
        startTime: at(1_000),
        attributes: { 'thread.id': '4242' },
      }).end(at(2_000));
      const transaction = await sentTransaction();

      expect(longTaskSpans(transaction)).toEqual([
        expect.objectContaining({ data: expect.objectContaining({ 'thread.id': '4242' }) }),
      ]);
    });

    it('does not add a thread id when the transaction has none', async () => {
      setupWithSpans();
      observer().emitEntries({ startTime: 1_200, duration: 300 });

      const transaction = await endTransaction(1_000, 2_000);

      expect(longTaskSpans(transaction)).toEqual([
        expect.objectContaining({ data: expect.not.objectContaining({ 'thread.id': expect.anything() }) }),
      ]);
    });

    it('adds long tasks that the observer delivers while the transaction is open as child spans', async () => {
      setupWithSpans();

      startSpanManual({ name: 'Screen', forceTransaction: true, startTime: at(1_000) }, span => {
        observer().emitEntries({ startTime: 700, duration: 200 }, { startTime: 900, duration: 300 });
        span.end(at(2_000));
      });
      const transaction = await sentTransaction();

      expect(longTaskSpans(transaction)).toEqual([
        expect.objectContaining({
          description: 'JS thread blocked',
          op: 'ui.long-task',
          origin: 'auto.ui.long_task',
          parent_span_id: transaction?.contexts?.trace?.span_id,
          start_timestamp: expect.closeTo(at(900), 6),
          timestamp: expect.closeTo(at(1_200), 6),
          data: expect.objectContaining({ 'thread.name': 'javascript' }),
        }),
      ]);
    });

    it('keeps an idle transaction open for long tasks after its last child span', async () => {
      setupWithSpans();

      const idleSpan = startIdleSpan({ name: 'Screen', startTime: at(1_000) });
      startInactiveSpan({ name: 'child', startTime: at(1_000) }).end(at(1_500));
      observer().emitEntries({ startTime: 1_600, duration: 300 });
      idleSpan.end(at(3_000));
      const transaction = await sentTransaction();

      expect(transaction?.timestamp).toBeCloseTo(at(1_900), 6);
      expect(longTaskSpans(transaction)).toEqual([
        expect.objectContaining({ start_timestamp: expect.closeTo(at(1_600), 6) }),
      ]);
    });

    it('lets only the long tasks in the idle timeout after the last other child extend an idle transaction', async () => {
      setupWithSpans();

      const idleSpan = startIdleSpan({ name: 'Screen', startTime: at(1_000) });
      startInactiveSpan({ name: 'child', startTime: at(1_000) }).end(at(1_500));
      observer().emitEntries({ startTime: 1_600, duration: 300 });
      observer().emitEntries({ startTime: 2_400, duration: 300 });
      observer().emitEntries({ startTime: 3_200, duration: 300 });
      idleSpan.end(at(5_000));
      const transaction = await sentTransaction();

      expect(transaction?.timestamp).toBeCloseTo(at(2_700), 6);
      expect(longTaskSpans(transaction)).toEqual([
        expect.objectContaining({ start_timestamp: expect.closeTo(at(1_600), 6) }),
        expect.objectContaining({ start_timestamp: expect.closeTo(at(2_400), 6) }),
      ]);
    });

    it('does not add spans without the spans option', async () => {
      setup();
      observer().emitEntries({ startTime: 1_200, duration: 300 });

      const transaction = await endTransaction(1_000, 2_000);

      expect(longTaskSpans(transaction)).toEqual([]);
      expect(observer().takeRecords).not.toHaveBeenCalled();
    });

    it('adds long tasks that the observer has not delivered yet', async () => {
      setupWithSpans();
      observer().takeRecords.mockReturnValueOnce([{ startTime: 1_500, duration: 300 }]);

      const transaction = await endTransaction(1_000, 2_000);

      expect(longTaskSpans(transaction)).toEqual([
        expect.objectContaining({ start_timestamp: expect.closeTo(at(1_500), 6) }),
      ]);
      expect(beforeSendMetric).toHaveBeenCalledWith(expect.objectContaining({ value: 300 }));
    });

    it('does not add long tasks shorter than minDurationMs', async () => {
      setupWithSpans({ minDurationMs: 300 });
      observer().emitEntries({ startTime: 1_200, duration: 299 });

      const transaction = await endTransaction(1_000, 2_000);

      expect(longTaskSpans(transaction)).toEqual([]);
    });

    it('adds spans when metrics are disabled', async () => {
      setupWithSpans(undefined, { enableMetrics: false });
      observer().emitEntries({ startTime: 1_200, duration: 300 });

      const transaction = await endTransaction(1_000, 2_000);

      expect(longTaskSpans(transaction)).toHaveLength(1);
    });

    it('does not read pending long tasks when tracing is disabled', () => {
      setupWithSpans(undefined, { tracesSampleRate: undefined });

      startInactiveSpan({ name: 'Screen', forceTransaction: true }).end();

      expect(observer().takeRecords).not.toHaveBeenCalled();
    });

    it('does not add spans to unsampled transactions', () => {
      setupWithSpans(undefined, { tracesSampleRate: 0 });

      startInactiveSpan({ name: 'Screen', forceTransaction: true }).end();

      expect(observer().takeRecords).not.toHaveBeenCalled();
    });

    it('keeps only the latest 100 long tasks', async () => {
      setupWithSpans();
      observer().emitEntries(
        ...Array.from({ length: 101 }, (_, index) => ({ startTime: 1_000 + index, duration: 300 })),
      );

      const transaction = await endTransaction(1_000, 2_000);

      expect(longTaskSpans(transaction)).toHaveLength(100);
      expect(longTaskSpans(transaction)[0]).toEqual(
        expect.objectContaining({ start_timestamp: expect.closeTo(at(1_001), 6) }),
      );
    });

    it('sends the transaction when reading pending long tasks throws', async () => {
      setupWithSpans();
      observer().takeRecords.mockImplementationOnce(() => {
        throw new Error('native module missing');
      });

      const transaction = await endTransaction(1_000, 2_000);

      expect(transaction).toBeDefined();
    });
  });

  it('does not throw when reading supportedEntryTypes throws', () => {
    RN_GLOBAL_OBJ.PerformanceObserver = class extends FakePerformanceObserver {
      public static get supportedEntryTypes(): ReadonlyArray<string> {
        throw new Error('native module missing');
      }
    };

    expect(() => setup()).not.toThrow();
    expect(FakePerformanceObserver.instances).toHaveLength(0);
  });

  it('does not observe when React Native does not run in bridgeless mode', () => {
    RN_GLOBAL_OBJ.RN$Bridgeless = undefined;

    setup();

    expect(FakePerformanceObserver.instances).toHaveLength(0);
  });

  it('does not throw when observe throws', () => {
    RN_GLOBAL_OBJ.PerformanceObserver = class extends FakePerformanceObserver {
      public observe = jest.fn(() => {
        throw new Error('observe failed');
      });
    };

    expect(() => setup()).not.toThrow();
  });

  describe('context at the start of the task', () => {
    const START_MS = 1_700_000_000_000;
    let nowMs: number;

    const observer = (): FakePerformanceObserver => FakePerformanceObserver.instances[0]!;
    const at = (ms: number): number => (START_MS + ms) / 1000;
    const advanceTo = (ms: number): void => {
      nowMs = ms;
    };
    const metricAttributes = (): Array<Record<string, unknown> | undefined> =>
      beforeSendMetric.mock.calls.map(([metric]) => metric.attributes);
    const emit = (hook: string, value: unknown): void => getClient<ReactNativeClient>()?.emit(hook, value);
    const changeAppState = (state: string): void => {
      const listener = (AppState.addEventListener as jest.Mock).mock.calls.at(-1)?.[1];
      listener(state);
    };

    beforeEach(() => {
      nowMs = 0;
      jest.spyOn(performance, 'now').mockImplementation(() => nowMs);
      jest.spyOn(Date, 'now').mockImplementation(() => START_MS + nowMs);
      (AppState as { currentState: string }).currentState = 'active';
    });

    it('adds the route id at the start of each task', () => {
      setup();

      advanceTo(1_000);
      emit('currentRouteChange', 'Home');
      advanceTo(2_000);
      emit('currentRouteChange', 'Settings');
      advanceTo(5_000);
      observer().emitEntries(
        { startTime: 500, duration: 300 },
        { startTime: 1_500, duration: 300 },
        { startTime: 2_500, duration: 300 },
      );

      expect(metricAttributes()).toEqual([
        expect.not.objectContaining({ 'router.navigation.route.id': expect.anything() }),
        expect.objectContaining({ 'router.navigation.route.id': 'Home' }),
        expect.objectContaining({ 'router.navigation.route.id': 'Settings' }),
      ]);
    });

    it('adds the context to the long tasks that a transaction reads before the observer delivers them', async () => {
      setup({ spans: true });
      emit('appStartEnd', START_MS);

      advanceTo(1_000);
      emit('currentRouteChange', 'Home');
      advanceTo(5_000);
      observer().takeRecords.mockReturnValueOnce([{ startTime: 1_500, duration: 300 }]);
      startInactiveSpan({ name: 'Screen', forceTransaction: true, startTime: at(1_000) }).end(at(2_000));
      await getClient()?.flush();

      expect(metricAttributes()).toEqual([
        expect.objectContaining({ 'router.navigation.route.id': 'Home', 'app.start_phase': 'steady_state' }),
      ]);
    });

    it('adds the foreground state at the start of each task', () => {
      setup();

      advanceTo(2_000);
      changeAppState('background');
      advanceTo(5_000);
      observer().emitEntries({ startTime: 1_500, duration: 300 }, { startTime: 2_500, duration: 300 });

      expect(metricAttributes()).toEqual([
        expect.objectContaining({ 'app.in_foreground': true }),
        expect.objectContaining({ 'app.in_foreground': false }),
      ]);
    });

    it('does not add the foreground state when the app state is unknown', () => {
      (AppState as { currentState: string }).currentState = 'unknown';
      setup();

      observer().emitEntries({ startTime: 0, duration: 300 });

      expect(metricAttributes()).toEqual([expect.not.objectContaining({ 'app.in_foreground': expect.anything() })]);
    });

    it('adds the name of the root span at the start of each task', () => {
      setup();

      const rootSpan = startInactiveSpan({
        name: 'Home',
        op: 'navigation',
        forceTransaction: true,
        startTime: at(1_000),
      });
      advanceTo(2_000);
      rootSpan.end();
      advanceTo(5_000);
      observer().emitEntries({ startTime: 1_500, duration: 300 }, { startTime: 2_500, duration: 300 });

      expect(metricAttributes()).toEqual([
        expect.objectContaining({ 'sentry.segment.name': 'Home' }),
        expect.anything(),
      ]);
      expect(metricAttributes()[1]).not.toHaveProperty('sentry.segment.name');
      expect(metricAttributes()[0]).not.toHaveProperty('sentry.op');
    });

    it('adds the name of a root span that ends after its recorded end', () => {
      setup();

      const idleSpan = startInactiveSpan({ name: 'Home', forceTransaction: true, startTime: at(1_000) });
      advanceTo(3_000);
      idleSpan.end(at(1_200));
      advanceTo(5_000);
      observer().emitEntries({ startTime: 2_000, duration: 300 });

      expect(metricAttributes()).toEqual([expect.objectContaining({ 'sentry.segment.name': 'Home' })]);
    });

    it('links the metric to the root span at the start of the task', async () => {
      setup();
      const envelopes: Envelope[] = [];
      getClient()?.on('beforeEnvelope', envelope => envelopes.push(envelope));

      const rootSpan = startInactiveSpan({ name: 'Home', forceTransaction: true, startTime: at(1_000) });
      advanceTo(2_000);
      rootSpan.end();
      advanceTo(5_000);
      startSpanManual({ name: 'Later', forceTransaction: true }, span => {
        observer().emitEntries({ startTime: 1_500, duration: 300 });
        span.end();
      });
      await getClient()?.flush();

      const metricItem = envelopes.flatMap(([, items]) => items).find(([header]) => header.type === 'trace_metric');
      expect((metricItem?.[1] as { items: unknown[] }).items[0]).toEqual(
        expect.objectContaining({ trace_id: rootSpan.spanContext().traceId, span_id: rootSpan.spanContext().spanId }),
      );
    });

    it('adds the app start phase of each task', () => {
      setup();
      emit('appStartEnd', START_MS + 2_000);

      advanceTo(5_000);
      observer().emitEntries({ startTime: 1_500, duration: 300 }, { startTime: 2_500, duration: 300 });

      expect(metricAttributes()).toEqual([
        expect.objectContaining({ 'app.start_phase': 'starting' }),
        expect.objectContaining({ 'app.start_phase': 'steady_state' }),
      ]);
    });

    it('does not add the app start phase before the app start ends without app start tracking', () => {
      setup();

      observer().emitEntries({ startTime: 0, duration: 300 });

      expect(metricAttributes()).toEqual([expect.not.objectContaining({ 'app.start_phase': expect.anything() })]);
    });

    describe('before the app start ends', () => {
      const setupWithAppStart = (clientOptions?: Partial<TestClientOptions>): void =>
        setup(undefined, {
          integrations: [{ name: 'AppStart' }, longTaskIntegration()],
          enableAppStartTracking: true,
          ...clientOptions,
        });

      it('reports the waiting tasks with the phase when the app start ends', () => {
        setupWithAppStart();
        advanceTo(1_000);
        observer().emitEntries({ startTime: 500, duration: 300 });

        expect(beforeSendMetric).not.toHaveBeenCalled();

        advanceTo(2_000);
        emit('appStartEnd', START_MS + 2_000);

        expect(metricAttributes()).toEqual([expect.objectContaining({ 'app.start_phase': 'starting' })]);
      });

      it('reports the waiting tasks with the phase when the first root span is not sampled', () => {
        setupWithAppStart({ integrations: [appStartIntegration(), longTaskIntegration()], tracesSampleRate: 0 });
        _setAppStartEndData({ timestampMs: START_MS + 2_000, endFrames: null });
        advanceTo(1_000);
        observer().emitEntries({ startTime: 500, duration: 300 });

        expect(beforeSendMetric).not.toHaveBeenCalled();

        startInactiveSpan({ name: 'Home', forceTransaction: true }).end();
        _clearAppStartEndData();

        expect(metricAttributes()).toEqual([expect.objectContaining({ 'app.start_phase': 'starting' })]);
      });

      it('does not wait without the app start integration', () => {
        setupWithAppStart({ integrations: [longTaskIntegration()] });

        observer().emitEntries({ startTime: 0, duration: 300 });

        expect(beforeSendMetric).toHaveBeenCalledTimes(1);
      });

      it('does not wait when app start tracking is disabled', () => {
        setupWithAppStart({ enableAppStartTracking: false });

        observer().emitEntries({ startTime: 0, duration: 300 });

        expect(beforeSendMetric).toHaveBeenCalledTimes(1);
      });

      it('reports the waiting tasks without the phase after the deadline', () => {
        jest.useFakeTimers({ doNotFake: ['Date', 'performance'] });
        setupWithAppStart();
        observer().emitEntries({ startTime: 0, duration: 300 });

        jest.advanceTimersByTime(30_000);
        observer().emitEntries({ startTime: 100, duration: 300 });

        expect(metricAttributes()).toEqual([
          expect.not.objectContaining({ 'app.start_phase': expect.anything() }),
          expect.not.objectContaining({ 'app.start_phase': expect.anything() }),
        ]);
      });

      it('reports the oldest waiting task without the phase when more than 50 tasks wait', () => {
        setupWithAppStart();
        observer().emitEntries(...Array.from({ length: 51 }, (_, index) => ({ startTime: index, duration: 300 })));

        expect(beforeSendMetric).toHaveBeenCalledTimes(1);
        expect(metricAttributes()[0]).not.toHaveProperty('app.start_phase');
      });

      it('sends the waiting tasks when the client closes', async () => {
        const requestBodies: string[] = [];
        setupWithAppStart({
          transport: () =>
            createTransport({ recordDroppedEvent: () => undefined }, ({ body }) => {
              requestBodies.push(typeof body === 'string' ? body : new TextDecoder().decode(body));
              return resolvedSyncPromise({});
            }),
        });
        observer().emitEntries({ startTime: 0, duration: 300 });

        await getClient()?.close();

        expect(requestBodies.filter(body => body.includes('react_native.long_task.duration'))).toHaveLength(1);
      });
    });
  });

  describe('events', () => {
    const START_MS = 1_700_000_000_000;
    let nowMs: number;

    const observer = (): FakePerformanceObserver => FakePerformanceObserver.instances[0]!;
    const advanceTo = (ms: number): void => {
      nowMs = ms;
    };
    const sentEvents = async (): Promise<Event[]> => {
      const client = getClient<TestClient>();
      await client?.flush();
      return client?.eventQueue.filter(event => event.type === undefined) ?? [];
    };

    beforeEach(() => {
      nowMs = 0;
      jest.spyOn(performance, 'now').mockImplementation(() => nowMs);
      jest.spyOn(Date, 'now').mockImplementation(() => START_MS + nowMs);
      (AppState as { currentState: string }).currentState = 'active';
    });

    it('captures a warning event for each long task at or above captureThresholdMs', async () => {
      setup({ captureThresholdMs: 1_000 });

      advanceTo(10_000);
      observer().emitEntries({ startTime: 1_000, duration: 999 }, { startTime: 3_000, duration: 1_500 });

      expect(await sentEvents()).toEqual([
        expect.objectContaining({
          level: 'warning',
          message: 'JS thread blocked for 1500 ms',
          timestamp: (START_MS + 4_500) / 1000,
          fingerprint: ['long-task'],
          contexts: expect.objectContaining({ long_task: { duration_ms: 1_500 } }),
        }),
      ]);
    });

    it('does not capture events without captureThresholdMs', async () => {
      setup();

      observer().emit(5_000);

      expect(await sentEvents()).toEqual([]);
    });

    it('keeps only the breadcrumbs up to the end of the task', async () => {
      setup({ captureThresholdMs: 1_000 });

      advanceTo(1_000);
      addBreadcrumb({ message: 'before' });
      advanceTo(2_500);
      addBreadcrumb({ message: 'during' });
      advanceTo(3_000);
      addBreadcrumb({ message: 'at the end' });
      advanceTo(4_000);
      addBreadcrumb({ message: 'after' });
      observer().emitEntries({ startTime: 2_000, duration: 1_000 });

      const [event] = await sentEvents();
      expect(event?.breadcrumbs?.map(({ message }) => message)).toEqual(['before', 'during', 'at the end']);
    });

    it('does not change the breadcrumbs of other events', async () => {
      setup({ captureThresholdMs: 1_000 });

      addBreadcrumb({ message: 'before' });
      advanceTo(5_000);
      addBreadcrumb({ message: 'after' });
      captureMessage('other');
      const [other] = await sentEvents();

      expect(other?.breadcrumbs?.map(({ message }) => message)).toEqual(['before', 'after']);
    });

    it('groups the events by the route at the start of the task', async () => {
      setup({ captureThresholdMs: 1_000 });
      const emitRoute = (routeId: string): void => getClient<ReactNativeClient>()?.emit('currentRouteChange', routeId);

      advanceTo(1_000);
      emitRoute('Home');
      advanceTo(5_000);
      emitRoute('Settings');
      advanceTo(10_000);
      observer().emitEntries({ startTime: 2_000, duration: 1_000 });

      expect(await sentEvents()).toEqual([
        expect.objectContaining({
          fingerprint: ['long-task', 'Home'],
          contexts: expect.objectContaining({ app: expect.objectContaining({ view_names: ['Home'] }) }),
        }),
      ]);
    });

    it('captures events for tasks shorter than minDurationMs', async () => {
      setup({ minDurationMs: 2_000, captureThresholdMs: 1_000 });

      observer().emit(1_000);

      expect(await sentEvents()).toHaveLength(1);
      expect(beforeSendMetric).not.toHaveBeenCalled();
    });

    it('adds the foreground state at the start of the task', async () => {
      (AppState as { currentState: string }).currentState = 'background';
      setup({ captureThresholdMs: 1_000 });

      advanceTo(5_000);
      const listener = (AppState.addEventListener as jest.Mock).mock.calls.at(-1)?.[1];
      listener('active');
      advanceTo(10_000);
      observer().emitEntries({ startTime: 1_000, duration: 1_000 }, { startTime: 6_000, duration: 1_000 });

      expect(await sentEvents()).toEqual([
        expect.objectContaining({ contexts: expect.objectContaining({ app: { in_foreground: false } }) }),
        expect.objectContaining({ contexts: expect.objectContaining({ app: { in_foreground: true } }) }),
      ]);
    });

    it('sends the long tasks of one route with the default dedupe integration', async () => {
      setup(undefined, { integrations: [dedupeIntegration(), longTaskIntegration({ captureThresholdMs: 1_000 })] });
      getClient<ReactNativeClient>()?.emit('currentRouteChange', 'Home');

      advanceTo(10_000);
      observer().emitEntries(
        { startTime: 1_000, duration: 1_000 },
        { startTime: 3_000, duration: 1_200 },
        { startTime: 5_000, duration: 1_400 },
      );

      expect((await sentEvents()).map(({ message }) => message)).toEqual([
        'JS thread blocked for 1000 ms',
        'JS thread blocked for 1200 ms',
        'JS thread blocked for 1400 ms',
      ]);
    });

    it('captures at most 10 events per launch', async () => {
      setup({ captureThresholdMs: 1_000 });

      observer().emit(...Array.from({ length: 11 }, (_, i) => 1_000 + i));

      expect(await sentEvents()).toHaveLength(10);
      expect(beforeSendMetric).toHaveBeenCalledTimes(11);
    });

    it('captures events when metrics are disabled', async () => {
      setup({ captureThresholdMs: 1_000 }, { enableMetrics: false });

      observer().emit(1_000);

      expect(await sentEvents()).toHaveLength(1);
    });
  });

  it('disconnects the observer when the client closes', async () => {
    setup();

    await getClient()?.close();

    expect(FakePerformanceObserver.instances[0]?.disconnect).toHaveBeenCalledTimes(1);
  });
});
