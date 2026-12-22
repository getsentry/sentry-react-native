import type { Event } from '@sentry/core';

import { getClient, getOriginalFunction, startInactiveSpan, timestampInSeconds } from '@sentry/core';
import { Platform } from 'react-native';

import type { ReactNativeTracingOptions } from '../../src/js/tracing/reactnativetracing';
import type { TestClient } from '../mocks/client';

import { ignoreEmptyBackNavigation, onlySampleIfChildSpans } from '../../src/js/tracing/onSpanEndUtils';
import { reactNativeTracingIntegration } from '../../src/js/tracing/reactnativetracing';
import { startIdleSpan } from '../../src/js/tracing/span';
import { RN_GLOBAL_OBJ } from '../../src/js/utils/worldwide';
import { setupTestClient } from '../mocks/client';

type Entry = { name: string; entryType: string; startTime: number; duration: number };
type EntriesCallback = (list: { getEntries: () => Entry[] }) => void;

class FakePerformanceObserver {
  public static supportedEntryTypes: ReadonlyArray<string> = ['mark', 'measure'];
  public static instances: FakePerformanceObserver[] = [];

  public observe = jest.fn();
  public takeRecords = jest.fn((): Entry[] => []);
  public disconnect = jest.fn();

  public constructor(public callback: EntriesCallback) {
    FakePerformanceObserver.instances.push(this);
  }

  public emit(...entries: Entry[]): void {
    this.callback({ getEntries: () => entries });
  }
}

const PERFORMANCE_NOW_MS = 100_000;

const mark = (name: string, startTime: number): Entry => ({ name, entryType: 'mark', startTime, duration: 0 });
const measure = (name: string, startTime: number, duration: number): Entry => ({
  name,
  entryType: 'measure',
  startTime,
  duration,
});

describe('Performance API spans', () => {
  beforeAll(() => {
    // The Jest environment of React Native has no `performance.measure()`.
    RN_GLOBAL_OBJ.performance!.measure = jest.fn();
  });

  /** The `timestampInSeconds()` value of `performance.now() === 0`. */
  let timeOriginSeconds: number;

  const at = (ms: number): number => timeOriginSeconds + ms / 1000;

  const observer = (): FakePerformanceObserver => FakePerformanceObserver.instances[0]!;

  const setup = (options?: Partial<ReactNativeTracingOptions>): void => {
    setupTestClient({
      enableAppStartTracking: false,
      integrations: [reactNativeTracingIntegration({ enablePerformanceApiSpans: true, ...options })],
    });
  };

  const sentTransaction = async (): Promise<Event | undefined> => {
    const client = getClient<TestClient>();
    await client?.flush();
    return client?.eventQueue.find(event => event.type === 'transaction');
  };

  const endTransaction = async (startMs: number, endMs: number): Promise<Event | undefined> => {
    startInactiveSpan({ name: 'Screen', forceTransaction: true, startTime: at(startMs) }).end(at(endMs));
    return sentTransaction();
  };

  const performanceApiSpans = (event: Event | undefined): unknown[] =>
    event?.spans?.filter(span => span.origin === 'auto.ui.performance_api') ?? [];

  beforeEach(() => {
    jest.spyOn(performance, 'now').mockReturnValue(PERFORMANCE_NOW_MS);
    jest.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    timeOriginSeconds = timestampInSeconds() - PERFORMANCE_NOW_MS / 1000;

    FakePerformanceObserver.supportedEntryTypes = ['mark', 'measure'];
    FakePerformanceObserver.instances = [];
    RN_GLOBAL_OBJ.PerformanceObserver = FakePerformanceObserver;
  });

  afterEach(async () => {
    await getClient()?.close();
    delete RN_GLOBAL_OBJ.PerformanceObserver;
    jest.restoreAllMocks();
  });

  it('does not observe or wrap performance.measure() by default', () => {
    const measureFn = jest.fn();
    RN_GLOBAL_OBJ.performance!.measure = measureFn;

    setupTestClient({ enableAppStartTracking: false, integrations: [reactNativeTracingIntegration()] });

    expect(FakePerformanceObserver.instances).toHaveLength(0);
    expect(RN_GLOBAL_OBJ.performance?.measure).toBe(measureFn);
  });

  it('does not observe on the web', () => {
    const originalOS = Platform.OS;
    Platform.OS = 'web';

    setup();
    Platform.OS = originalOS;

    expect(FakePerformanceObserver.instances).toHaveLength(0);
  });

  it('does not wrap performance.measure() when the observer fails', () => {
    const measureFn = jest.fn();
    RN_GLOBAL_OBJ.performance!.measure = measureFn;
    RN_GLOBAL_OBJ.PerformanceObserver = class extends FakePerformanceObserver {
      public observe = jest.fn(() => {
        throw new Error('observe failed');
      });
    };

    setup();

    expect(getOriginalFunction(RN_GLOBAL_OBJ.performance!.measure)).toBeUndefined();
  });

  it('observes buffered marks and measures', () => {
    setup();

    expect(FakePerformanceObserver.instances).toHaveLength(1);
    expect(observer().observe.mock.calls).toEqual([
      [{ type: 'mark', buffered: true }],
      [{ type: 'measure', buffered: true }],
    ]);
  });

  it('adds the marks and measures that overlap the transaction as child spans', async () => {
    setup();
    observer().emit(
      mark('before', 900),
      mark('inside', 1_200),
      measure('overlaps the start', 800, 300),
      measure('inside', 1_300, 200),
      measure('after', 2_100, 100),
    );

    const transaction = await endTransaction(1_000, 2_000);

    expect(performanceApiSpans(transaction)).toEqual([
      expect.objectContaining({
        op: 'mark',
        description: 'inside',
        origin: 'auto.ui.performance_api',
        parent_span_id: transaction?.contexts?.trace?.span_id,
        trace_id: transaction?.contexts?.trace?.trace_id,
        start_timestamp: expect.closeTo(at(1_200), 6),
        timestamp: expect.closeTo(at(1_200), 6),
      }),
      expect.objectContaining({
        op: 'measure',
        description: 'overlaps the start',
        start_timestamp: expect.closeTo(at(800), 6),
        timestamp: expect.closeTo(at(1_100), 6),
      }),
      expect.objectContaining({
        op: 'measure',
        description: 'inside',
        start_timestamp: expect.closeTo(at(1_300), 6),
        timestamp: expect.closeTo(at(1_500), 6),
      }),
    ]);
  });

  it('adds the entries in the idle time of an idle transaction before its end is trimmed', async () => {
    setup();
    const transaction = startIdleSpan(
      { name: 'Screen', forceTransaction: true, startTime: at(1_000) },
      { idleTimeout: 1_000, finalTimeout: 30_000 },
    );
    startInactiveSpan({ name: 'child', parentSpan: transaction, startTime: at(1_100) }).end(at(1_500));
    observer().emit(mark('before', 900), measure('in the idle time', 1_700, 100));
    observer().takeRecords.mockReturnValueOnce([mark('pending', 1_900)]);

    transaction.end(at(2_500));
    const event = await sentTransaction();

    expect(event?.timestamp).toBeCloseTo(at(1_900), 6);
    expect(performanceApiSpans(event)).toEqual([
      expect.objectContaining({
        op: 'measure',
        description: 'in the idle time',
        origin: 'auto.ui.performance_api',
        parent_span_id: event?.contexts?.trace?.span_id,
        start_timestamp: expect.closeTo(at(1_700), 6),
        timestamp: expect.closeTo(at(1_800), 6),
      }),
      expect.objectContaining({ op: 'mark', description: 'pending', start_timestamp: expect.closeTo(at(1_900), 6) }),
    ]);
  });

  it('adds an entry only to the idle transaction whose idle time it is in', async () => {
    setup({ idleTimeoutMs: 1_000 });
    const previousScreen = startIdleSpan(
      { name: 'Previous screen', forceTransaction: true, startTime: at(1_000) },
      { idleTimeout: 1_000, finalTimeout: 30_000 },
    );
    startInactiveSpan({ name: 'child', parentSpan: previousScreen, startTime: at(1_100) }).end(at(1_500));
    const currentScreen = startIdleSpan(
      { name: 'Current screen', forceTransaction: true, startTime: at(3_000) },
      { idleTimeout: 1_000, finalTimeout: 30_000 },
    );
    startInactiveSpan({ name: 'child', parentSpan: currentScreen, startTime: at(3_100) }).end(at(3_500));
    observer().emit(mark('current screen mark', 3_800));

    previousScreen.end(at(5_000));
    currentScreen.end(at(5_000));
    await getClient<TestClient>()?.flush();
    const events = getClient<TestClient>()!.eventQueue.filter(event => event.type === 'transaction');

    const previous = events.find(event => event.transaction === 'Previous screen');
    const current = events.find(event => event.transaction === 'Current screen');
    expect(previous?.timestamp).toBeCloseTo(at(1_500), 6);
    expect(performanceApiSpans(previous)).toEqual([]);
    expect(current?.timestamp).toBeCloseTo(at(3_800), 6);
    expect(performanceApiSpans(current)).toEqual([expect.objectContaining({ description: 'current screen mark' })]);
  });

  it('does not add an entry that ends after the idle window to the idle transaction', async () => {
    setup({ idleTimeoutMs: 1_000 });
    const transaction = startIdleSpan(
      { name: 'Screen', forceTransaction: true, startTime: at(1_000) },
      { idleTimeout: 1_000, finalTimeout: 30_000 },
    );
    startInactiveSpan({ name: 'child', parentSpan: transaction, startTime: at(1_100) }).end(at(1_500));
    observer().emit(measure('crosses the end', 1_400, 1_500));

    transaction.end(at(5_000));
    const event = await sentTransaction();

    expect(event?.timestamp).toBeCloseTo(at(1_500), 6);
    expect(performanceApiSpans(event)).toEqual([]);
  });

  it('does not keep a touch transaction that has only Performance API spans', async () => {
    setup();
    const transaction = startIdleSpan(
      { name: 'touch', op: 'ui.action.touch', startTime: at(1_000) },
      { idleTimeout: 1_000, finalTimeout: 30_000 },
    );
    onlySampleIfChildSpans(getClient()!, transaction);
    observer().emit(mark('library tick', 1_200));

    transaction.end(at(2_000));

    expect(await sentTransaction()).toBeUndefined();
  });

  it('does not keep an empty back navigation that has only Performance API spans', async () => {
    setup();
    const transaction = startIdleSpan(
      { name: 'Screen', op: 'navigation', startTime: at(1_000), attributes: { 'route.has_been_seen': true } },
      { idleTimeout: 1_000, finalTimeout: 30_000 },
    );
    ignoreEmptyBackNavigation(getClient(), transaction);
    observer().emit(measure('library work', 1_200, 100));

    transaction.end(at(2_000));

    expect(await sentTransaction()).toBeUndefined();
  });

  it('keeps the transaction when reading the pending entries fails', async () => {
    setup();
    observer().emit(mark('delivered', 1_200));
    observer().takeRecords.mockImplementation(() => {
      throw new Error('native module missing');
    });
    const idleTransaction = startIdleSpan(
      { name: 'Screen', forceTransaction: true, startTime: at(1_000) },
      { idleTimeout: 1_000, finalTimeout: 30_000 },
    );
    startInactiveSpan({ name: 'child', parentSpan: idleTransaction, startTime: at(1_100) }).end(at(1_500));

    expect(() => idleTransaction.end(at(2_000))).not.toThrow();
    const event = await sentTransaction();

    expect(performanceApiSpans(event)).toEqual([expect.objectContaining({ description: 'delivered' })]);
  });

  it('reads the entries that are not delivered yet when the transaction is sent', async () => {
    setup();
    observer().takeRecords.mockReturnValueOnce([measure('pending', 1_500, 100)]);

    const transaction = await endTransaction(1_000, 2_000);

    expect(performanceApiSpans(transaction)).toEqual([expect.objectContaining({ description: 'pending' })]);
  });

  it('ignores the entries that match ignorePerformanceApiSpans', async () => {
    setup({ ignorePerformanceApiSpans: ['ignored mark', /^lib:/] });
    observer().emit(mark('ignored mark', 1_100), measure('lib:render', 1_200, 100), mark('kept', 1_300));

    const transaction = await endTransaction(1_000, 2_000);

    expect(performanceApiSpans(transaction)).toEqual([expect.objectContaining({ description: 'kept' })]);
  });

  it('ignores the measures for DevTools, for example the measures of React', async () => {
    setup();
    RN_GLOBAL_OBJ.performance?.measure?.('Update', {
      start: 1_100,
      end: 1_200,
      detail: { devtools: { track: 'Scheduler \u269b' } },
    });
    observer().emit(measure('Update', 1_100, 100), measure('Update', 1_300, 100));

    const transaction = await endTransaction(1_000, 2_000);

    expect(performanceApiSpans(transaction)).toEqual([
      expect.objectContaining({ description: 'Update', start_timestamp: expect.closeTo(at(1_300), 6) }),
    ]);
  });

  it('keeps at most 1000 entries', async () => {
    setup();
    observer().emit(
      mark('dropped', 1_100),
      ...Array.from({ length: 1_000 }, (_, i) => mark(`mark ${i}`, 1_200 + i / 10)),
    );

    const transaction = await endTransaction(1_000, 2_000);

    const spans = performanceApiSpans(transaction);
    expect(spans).toHaveLength(1_000);
    expect(spans).not.toContainEqual(expect.objectContaining({ description: 'dropped' }));
  });

  it('does not observe when the environment does not report marks and measures', () => {
    FakePerformanceObserver.supportedEntryTypes = ['longtask'];

    setup();

    expect(FakePerformanceObserver.instances).toHaveLength(0);
  });

  it('disconnects the observer when the client closes', async () => {
    setup();

    await getClient()?.close();

    expect(observer().disconnect).toHaveBeenCalledTimes(1);
  });

  it('puts back the original performance.measure() when the client closes', async () => {
    const measureFn = jest.fn();
    RN_GLOBAL_OBJ.performance!.measure = measureFn;
    setup();
    expect(getOriginalFunction(RN_GLOBAL_OBJ.performance!.measure)).toBe(measureFn);

    await getClient()?.close();

    expect(RN_GLOBAL_OBJ.performance?.measure).toBe(measureFn);
  });
});
