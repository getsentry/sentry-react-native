import type { Client, Event, EventHint, Integration, Span } from '@sentry/core';

import { getClient, startIdleSpan, startInactiveSpan, timestampInSeconds } from '@sentry/core';
import { AppState } from 'react-native';

import type { ReactNativeClient } from '../../../../src/js/client';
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

  const expectStalls = (
    event: Event | undefined,
    expected: { count: number; total: number; longest: number },
  ): void => {
    expect(event?.measurements?.stall_count?.value).toBe(expected.count);
    expect(event?.measurements?.stall_total_time?.value).toBeCloseTo(expected.total, 3);
    expect(event?.measurements?.stall_longest_time?.value).toBeCloseTo(expected.longest, 3);
  };

  beforeEach(() => {
    jest.spyOn(performance, 'now').mockReturnValue(PERFORMANCE_NOW_MS);
    jest.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    timeOriginSeconds = timestampInSeconds() - PERFORMANCE_NOW_MS / 1000;

    FakePerformanceObserver.supportedEntryTypes = ['longtask'];
    FakePerformanceObserver.instances = [];
    RN_GLOBAL_OBJ.PerformanceObserver = FakePerformanceObserver;
    RN_GLOBAL_OBJ.RN$Bridgeless = true;
    (AppState as { currentState: string }).currentState = 'active';
  });

  afterEach(() => {
    getClient()?.close();
    delete RN_GLOBAL_OBJ.PerformanceObserver;
    RN_GLOBAL_OBJ.RN$Bridgeless = undefined;
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('observes long tasks instead of running a timer', () => {
    jest.useFakeTimers({ doNotFake: ['Date', 'performance'] });
    setup();

    startTransaction(1_000);

    expect(observer().observe).toHaveBeenCalledWith({ type: 'longtask', buffered: true });
    expect(jest.getTimerCount()).toBe(0);
  });

  it('adds the parts of the long tasks inside the transaction as stall measurements', async () => {
    setup();
    const transaction = startTransaction(1_000);

    observer().emit(
      { startTime: 700, duration: 200 },
      { startTime: 900, duration: 300 },
      { startTime: 1_400, duration: 150 },
      { startTime: 1_900, duration: 400 },
      { startTime: 2_000, duration: 300 },
    );
    transaction.end(at(2_000));

    expectStalls(await sentTransaction(), { count: 3, total: 450, longest: 200 });
  });

  it('measures stalls only up to the trimmed end of an idle transaction', async () => {
    setup();
    const transaction = startIdleSpan({ name: 'Screen', startTime: at(1_000) });
    startInactiveSpan({ name: 'child', parentSpan: transaction, startTime: at(1_100) }).end(at(1_500));

    observer().emit(
      { startTime: 1_200, duration: 100 },
      { startTime: 1_450, duration: 100 },
      { startTime: 2_000, duration: 300 },
    );
    transaction.end(at(3_000));

    const event = await sentTransaction();
    expect(event?.timestamp).toBeCloseTo(at(1_500), 6);
    expectStalls(event, { count: 2, total: 150, longest: 100 });
  });

  it('keeps at most 1000 stalls', async () => {
    setup();
    const transaction = startTransaction(1_000);

    observer().emit(
      { startTime: 1_000, duration: 100 },
      ...Array.from({ length: 1_000 }, (_, i) => ({ startTime: 1_200 + i, duration: 50 })),
    );
    transaction.end(at(5_000));

    expectStalls(await sentTransaction(), { count: 1_000, total: 50_000, longest: 50 });
  });

  it('ignores the long tasks that start while the app is not active', async () => {
    let nowMs = PERFORMANCE_NOW_MS;
    jest.spyOn(performance, 'now').mockImplementation(() => nowMs);
    jest.spyOn(Date, 'now').mockImplementation(() => 1_700_000_000_000 + nowMs - PERFORMANCE_NOW_MS);
    (AppState as { currentState: string }).currentState = 'background';
    setup();
    const transaction = startTransaction(1_000);

    nowMs = 1_500;
    const listener = (AppState.addEventListener as jest.Mock).mock.calls.at(-1)?.[1];
    listener('active');
    nowMs = PERFORMANCE_NOW_MS;
    observer().emit({ startTime: 1_200, duration: 200 }, { startTime: 1_600, duration: 100 });
    transaction.end(at(2_000));

    expectStalls(await sentTransaction(), { count: 1, total: 100, longest: 100 });
  });

  it('ignores long tasks shorter than minimumStallThresholdMs', async () => {
    setup(100);
    const transaction = startTransaction(1_000);

    observer().emit({ startTime: 1_100, duration: 99 }, { startTime: 1_300, duration: 100 });
    transaction.end(at(2_000));

    expectStalls(await sentTransaction(), { count: 1, total: 100, longest: 100 });
  });

  it('reads the long tasks that are not delivered yet when the transaction ends', async () => {
    setup();
    const transaction = startTransaction(1_000);
    observer().takeRecords.mockReturnValueOnce([{ startTime: 1_500, duration: 250 }]);

    transaction.end(at(2_000));

    expectStalls(await sentTransaction(), { count: 1, total: 250, longest: 250 });
  });

  it('adds the delivered stalls when reading the pending long tasks fails', async () => {
    setup();
    const transaction = startTransaction(1_000);
    observer().emit({ startTime: 1_200, duration: 100 });
    observer().takeRecords.mockImplementationOnce(() => {
      throw new Error('Native error');
    });

    transaction.end(at(2_000));

    expectStalls(await sentTransaction(), { count: 1, total: 100, longest: 100 });
  });

  it('adds zero measurements when no long task overlaps the transaction', async () => {
    setup();
    const transaction = startTransaction(1_000);

    transaction.end(at(2_000));

    expectStalls(await sentTransaction(), { count: 0, total: 0, longest: 0 });
  });

  it('does not keep the long tasks that are reported when no transaction runs after the first one', async () => {
    setup();
    startInactiveSpan({ name: 'First', forceTransaction: true, startTime: at(100) }).end(at(200));
    observer().emit({ startTime: 1_500, duration: 250 });

    startTransaction(1_000).end(at(2_000));
    await getClient<TestClient>()?.flush();

    const screen = getClient<TestClient>()?.eventQueue.find(event => event.transaction === 'Screen');
    expectStalls(screen, { count: 0, total: 0, longest: 0 });
  });

  describe('app start', () => {
    const LONG_TASKS = [
      { startTime: 200, duration: 300 },
      { startTime: 900, duration: 200 },
      { startTime: 1_200, duration: 100 },
    ];

    /**
     * Moves the start of the transaction back to the process start, as the app start integration does.
     * It attaches to the transaction named `attachTo`.
     */
    const fakeAppStartIntegration = (processStartMs: number, attachTo = 'Screen'): Integration => ({
      name: 'AppStart',
      processEvent(event: Event, _hint: EventHint, client: Client): Event {
        if (event.transaction === attachTo) {
          event.start_timestamp = at(processStartMs);
          (client as ReactNativeClient).emit('appStartAttached', event);
        }
        return event;
      },
    });

    const setupWithAppStart = (integrations: Integration[]): void => {
      setupTestClient({ enableStallTracking: true, enableAppStartTracking: true, integrations });
    };

    const sentTransactionNamed = async (name: string): Promise<Event | undefined> => {
      await getClient<TestClient>()?.flush();
      return getClient<TestClient>()?.eventQueue.find(event => event.transaction === name);
    };

    it.each([
      ['after', (appStart: Integration) => [stallTrackingIntegration(), appStart]],
      ['before', (appStart: Integration) => [appStart, stallTrackingIntegration()]],
    ])(
      'measures the stalls from the process start when the app start integration runs %s it',
      async (_order, integrations) => {
        setupWithAppStart(integrations(fakeAppStartIntegration(100)));
        observer().emit(...LONG_TASKS.slice(0, 2));
        const transaction = startTransaction(1_000);
        observer().takeRecords.mockReturnValueOnce(LONG_TASKS.slice(2));

        transaction.end(at(2_000));

        expectStalls(await sentTransaction(), { count: 3, total: 600, longest: 300 });
      },
    );

    it('measures only the transaction without the app start', async () => {
      setupWithAppStart([stallTrackingIntegration()]);
      const transaction = startTransaction(1_000);
      observer().emit(...LONG_TASKS);

      transaction.end(at(2_000));

      expectStalls(await sentTransaction(), { count: 2, total: 200, longest: 100 });
    });

    it('keeps the stalls before the first transaction when another transaction ends first', async () => {
      setupWithAppStart([stallTrackingIntegration(), fakeAppStartIntegration(100)]);
      observer().emit(...LONG_TASKS);
      const first = startTransaction(1_000);
      startInactiveSpan({ name: 'Other', forceTransaction: true, startTime: at(1_100) }).end(at(1_150));

      first.end(at(2_000));

      expectStalls(await sentTransactionNamed('Screen'), { count: 3, total: 600, longest: 300 });
    });

    it('measures the stalls from the process start when app start attaches to a later transaction', async () => {
      setupWithAppStart([stallTrackingIntegration(), fakeAppStartIntegration(100, 'Next')]);
      observer().emit(LONG_TASKS[0]!);
      // The first transaction ends with no other transaction running, for example before it is discarded.
      startInactiveSpan({ name: 'Discarded', forceTransaction: true, startTime: at(600) }).end(at(700));
      observer().emit(LONG_TASKS[1]!);
      const next = startInactiveSpan({ name: 'Next', forceTransaction: true, startTime: at(1_150) });
      observer().emit(LONG_TASKS[2]!);

      next.end(at(2_000));

      expectStalls(await sentTransactionNamed('Next'), { count: 3, total: 600, longest: 300 });
    });

    it('stops keeping the stalls without a transaction after app start attaches', async () => {
      setupWithAppStart([stallTrackingIntegration(), fakeAppStartIntegration(100)]);
      startTransaction(1_000).end(at(1_100));
      await getClient<TestClient>()?.flush();
      observer().emit({ startTime: 1_500, duration: 250 });

      startInactiveSpan({ name: 'Later', forceTransaction: true, startTime: at(1_200) }).end(at(2_000));

      expectStalls(await sentTransactionNamed('Later'), { count: 0, total: 0, longest: 0 });
    });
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
    expectStalls(firstEvent, { count: 2, total: 300, longest: 200 });
    expectStalls(secondEvent, { count: 2, total: 500, longest: 300 });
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

  it('runs the timer when React Native does not run in bridgeless mode', () => {
    jest.useFakeTimers({ doNotFake: ['Date', 'performance'] });
    RN_GLOBAL_OBJ.RN$Bridgeless = undefined;
    setup();

    startTransaction(1_000);

    expect(FakePerformanceObserver.instances).toHaveLength(0);
    expect(jest.getTimerCount()).toBe(1);
  });
});
