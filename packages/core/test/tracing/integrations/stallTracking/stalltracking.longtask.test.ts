import type { Event, Span } from '@sentry/core';

import { getClient, startInactiveSpan, timestampInSeconds } from '@sentry/core';

import type { TestClient } from '../../../mocks/client';

import { stallTrackingIntegration } from '../../../../src/js/tracing/integrations/stalltracking';
import { RN_GLOBAL_OBJ } from '../../../../src/js/utils/worldwide';
import { setupTestClient } from '../../../mocks/client';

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

  public emit(...entries: Entry[]): void {
    this.callback({ getEntries: () => entries });
  }
}

const PERFORMANCE_NOW_MS = 100_000;

describe('stallTrackingIntegration with long tasks', () => {
  /** The `timestampInSeconds()` value of `performance.now() === 0`. */
  let timeOriginSeconds: number;

  const at = (ms: number): number => timeOriginSeconds + ms / 1000;

  const observer = (): FakePerformanceObserver => FakePerformanceObserver.instances[0]!;

  const setup = (minimumStallThresholdMs?: number): void => {
    setupTestClient({
      enableStallTracking: true,
      enableAppStartTracking: false,
      integrations: [stallTrackingIntegration({ minimumStallThresholdMs })],
    });
  };

  const startTransaction = (startMs: number): Span =>
    startInactiveSpan({ name: 'Screen', forceTransaction: true, startTime: at(startMs) });

  const sentTransaction = async (): Promise<Event | undefined> => {
    const client = getClient<TestClient>();
    await client?.flush();
    return client?.eventQueue.find(event => event.type === 'transaction');
  };

  const stallMeasurements = (event: Event | undefined): Record<string, number | undefined> => ({
    count: event?.measurements?.stall_count?.value,
    total: event?.measurements?.stall_total_time?.value,
    longest: event?.measurements?.stall_longest_time?.value,
  });

  beforeEach(() => {
    jest.spyOn(performance, 'now').mockReturnValue(PERFORMANCE_NOW_MS);
    jest.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    timeOriginSeconds = timestampInSeconds() - PERFORMANCE_NOW_MS / 1000;

    FakePerformanceObserver.supportedEntryTypes = ['longtask'];
    FakePerformanceObserver.instances = [];
    RN_GLOBAL_OBJ.PerformanceObserver = FakePerformanceObserver;
  });

  afterEach(() => {
    getClient()?.close();
    delete RN_GLOBAL_OBJ.PerformanceObserver;
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('observes long tasks instead of running a timer', () => {
    jest.useFakeTimers({ doNotFake: ['Date', 'performance'] });
    setup();

    startTransaction(1_000);

    expect(observer().observe).toHaveBeenCalledWith({ type: 'longtask' });
    expect(jest.getTimerCount()).toBe(0);
  });

  it('adds the long tasks that overlap the transaction as stall measurements', async () => {
    setup();
    const transaction = startTransaction(1_000);

    observer().emit(
      { startTime: 700, duration: 200 },
      { startTime: 900, duration: 300 },
      { startTime: 1_400, duration: 100 },
      { startTime: 1_900, duration: 400 },
      { startTime: 2_000, duration: 300 },
    );
    transaction.end(at(2_000));

    expect(stallMeasurements(await sentTransaction())).toEqual({ count: 3, total: 800, longest: 400 });
  });

  it('ignores long tasks shorter than minimumStallThresholdMs', async () => {
    setup(100);
    const transaction = startTransaction(1_000);

    observer().emit({ startTime: 1_100, duration: 99 }, { startTime: 1_300, duration: 100 });
    transaction.end(at(2_000));

    expect(stallMeasurements(await sentTransaction())).toEqual({ count: 1, total: 100, longest: 100 });
  });

  it('reads the long tasks that are not delivered yet when the transaction ends', async () => {
    setup();
    const transaction = startTransaction(1_000);
    observer().takeRecords.mockReturnValueOnce([{ startTime: 1_500, duration: 250 }]);

    transaction.end(at(2_000));

    expect(stallMeasurements(await sentTransaction())).toEqual({ count: 1, total: 250, longest: 250 });
  });

  it('adds zero measurements when no long task overlaps the transaction', async () => {
    setup();
    const transaction = startTransaction(1_000);

    transaction.end(at(2_000));

    expect(stallMeasurements(await sentTransaction())).toEqual({ count: 0, total: 0, longest: 0 });
  });

  it('does not keep the long tasks that are reported when no transaction runs', async () => {
    setup();
    observer().emit({ startTime: 1_500, duration: 250 });

    startTransaction(1_000).end(at(2_000));

    expect(stallMeasurements(await sentTransaction())).toEqual({ count: 0, total: 0, longest: 0 });
  });

  it('measures each transaction separately when transactions overlap', async () => {
    setup();
    const first = startTransaction(1_000);
    const second = startTransaction(1_500);

    observer().emit({ startTime: 1_200, duration: 100 }, { startTime: 1_600, duration: 200 });
    first.end(at(2_000));
    observer().emit({ startTime: 2_500, duration: 300 });
    second.end(at(3_000));
    await getClient<TestClient>()?.flush();

    const [firstEvent, secondEvent] = getClient<TestClient>()!.eventQueue;
    expect(stallMeasurements(firstEvent)).toEqual({ count: 2, total: 300, longest: 200 });
    expect(stallMeasurements(secondEvent)).toEqual({ count: 2, total: 500, longest: 300 });
  });

  it('disconnects the observer when the client closes', async () => {
    setup();

    await getClient()?.close();

    expect(observer().disconnect).toHaveBeenCalledTimes(1);
  });

  it('runs the timer when React Native does not report long tasks', () => {
    jest.useFakeTimers({ doNotFake: ['Date', 'performance'] });
    FakePerformanceObserver.supportedEntryTypes = ['mark', 'measure'];
    setup();

    startTransaction(1_000);

    expect(FakePerformanceObserver.instances).toHaveLength(0);
    expect(jest.getTimerCount()).toBe(1);
  });
});
