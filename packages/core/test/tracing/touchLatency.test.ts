import type { Event, Span } from '@sentry/core';

import { getClient, spanToJSON, startInactiveSpan, timestampInSeconds } from '@sentry/core';
import { Platform } from 'react-native';

import type { TestClient } from '../mocks/client';

import { startUserInteractionSpan } from '../../src/js/tracing/integrations/userInteraction';
import { UI_ACTION_TOUCH } from '../../src/js/tracing/ops';
import { reactNativeTracingIntegration } from '../../src/js/tracing/reactnativetracing';
import { RN_GLOBAL_OBJ } from '../../src/js/utils/worldwide';
import { setupTestClient } from '../mocks/client';

type Entry = {
  name: string;
  entryType: string;
  startTime: number;
  duration: number;
  processingStart: number;
  processingEnd: number;
};

class FakePerformanceObserver {
  public static supportedEntryTypes: ReadonlyArray<string> = ['event'];
  public static instances: FakePerformanceObserver[] = [];

  public observe = jest.fn();
  public takeRecords = jest.fn((): Entry[] => []);
  public disconnect = jest.fn();

  public constructor(public callback: (list: { getEntries: () => Entry[] }) => void) {
    FakePerformanceObserver.instances.push(this);
  }

  public emit(...entries: Entry[]): void {
    this.callback({ getEntries: () => entries });
  }
}

const IDLE_TIMEOUT_MS = 100;

/** Converts a time on the SDK clock in seconds to a `performance.now()` time in milliseconds. */
const toPerformanceTime = (seconds: number): number => performance.now() - (timestampInSeconds() - seconds) * 1000;

/** An entry with times in seconds on the SDK clock. */
const touchEntry = (
  name: string,
  { start, processingStart, processingEnd, durationMs }: Record<string, number>,
): Entry => ({
  name,
  entryType: 'event',
  startTime: toPerformanceTime(start!),
  duration: durationMs!,
  processingStart: toPerformanceTime(processingStart!),
  processingEnd: toPerformanceTime(processingEnd!),
});

describe('observeTouchLatency', () => {
  const observer = (): FakePerformanceObserver => FakePerformanceObserver.instances[0]!;

  const setup = (enableUserInteractionTracing = true): void => {
    const tracing = reactNativeTracingIntegration({ idleTimeoutMs: IDLE_TIMEOUT_MS });
    setupTestClient({ enableAppStartTracking: false, enableUserInteractionTracing, integrations: [tracing] });
    tracing.setCurrentRoute('Home');
  };

  /** Starts a touch transaction with one real child span, as a tap that loads data. */
  const startTouch = (): Span => {
    const span = startUserInteractionSpan({ elementId: 'button', op: UI_ACTION_TOUCH })!;
    startInactiveSpan({ name: 'GET /items', op: 'http.client' }).end();
    return span;
  };

  const sentTransaction = async (): Promise<Event | undefined> => {
    jest.advanceTimersByTime(IDLE_TIMEOUT_MS + 1);
    const client = getClient<TestClient>();
    await client?.flush();
    return client?.eventQueue.find(event => event.type === 'transaction');
  };

  beforeEach(() => {
    jest.useFakeTimers({ advanceTimers: true, doNotFake: ['performance', 'Date'] });
    FakePerformanceObserver.supportedEntryTypes = ['event'];
    FakePerformanceObserver.instances = [];
    RN_GLOBAL_OBJ.PerformanceObserver = FakePerformanceObserver;
    RN_GLOBAL_OBJ.nativeFabricUIManager = {};
  });

  afterEach(async () => {
    await getClient()?.close();
    delete RN_GLOBAL_OBJ.PerformanceObserver;
    delete RN_GLOBAL_OBJ.nativeFabricUIManager;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('observes the event entries of 16 ms and longer', () => {
    setup();

    expect(observer().observe).toHaveBeenCalledWith({ type: 'event', buffered: true, durationThreshold: 16 });
  });

  it('adds the touch latency to the touch transaction', async () => {
    setup();
    const span = startTouch();
    const spanStart = spanToJSON(span).start_timestamp;
    const touchStart = spanStart - 0.08;

    observer().emit(
      touchEntry('touchstart', {
        start: touchStart,
        processingStart: spanStart - 0.001,
        processingEnd: spanStart + 0.02,
        durationMs: 150,
      }),
    );
    const event = await sentTransaction();

    expect(event?.start_timestamp).toBeCloseTo(touchStart, 3);
    expect(event?.measurements).toEqual(
      expect.objectContaining({
        touch_input_delay: { value: expect.closeTo(79, 0), unit: 'millisecond' },
        touch_processing_time: { value: expect.closeTo(21, 0), unit: 'millisecond' },
        touch_duration: { value: 150, unit: 'millisecond' },
      }),
    );
    expect(event?.spans?.filter(child => child.op === 'ui.interaction.touch')).toEqual([
      expect.objectContaining({
        description: 'touchstart',
        origin: 'auto.ui.event_timing',
        parent_span_id: span.spanContext().spanId,
        start_timestamp: expect.closeTo(touchStart, 3),
        timestamp: expect.closeTo(touchStart + 0.15, 3),
      }),
    ]);
  });

  it('reads the entries that React Native did not deliver yet', async () => {
    setup();
    const span = startTouch();
    const spanStart = spanToJSON(span).start_timestamp;
    observer().takeRecords.mockReturnValueOnce([
      touchEntry('touchstart', {
        start: spanStart - 0.05,
        processingStart: spanStart,
        processingEnd: spanStart + 0.01,
        durationMs: 60,
      }),
    ]);

    const event = await sentTransaction();

    expect(event?.measurements?.touch_duration).toEqual({ value: 60, unit: 'millisecond' });
  });

  it('does not change the transaction when no entry contains its start', async () => {
    setup();
    const span = startTouch();
    const spanStart = spanToJSON(span).start_timestamp;

    observer().emit(
      touchEntry('touchstart', {
        start: spanStart - 0.5,
        processingStart: spanStart - 0.4,
        processingEnd: spanStart - 0.3,
        durationMs: 200,
      }),
      touchEntry('click', {
        start: spanStart - 0.05,
        processingStart: spanStart,
        processingEnd: spanStart + 0.01,
        durationMs: 60,
      }),
    );
    const event = await sentTransaction();

    expect(event?.start_timestamp).toBe(spanStart);
    expect(event?.measurements?.touch_duration).toBeUndefined();
    expect(event?.spans?.filter(child => child.op === 'ui.interaction.touch')).toEqual([]);
  });

  it('does not send a touch transaction that has only the touch span', async () => {
    setup();
    const span = startUserInteractionSpan({ elementId: 'button', op: UI_ACTION_TOUCH })!;
    const spanStart = spanToJSON(span).start_timestamp;

    observer().emit(
      touchEntry('touchstart', {
        start: spanStart - 0.05,
        processingStart: spanStart,
        processingEnd: spanStart + 0.01,
        durationMs: 60,
      }),
    );

    expect(await sentTransaction()).toBeUndefined();
  });

  it('does not observe when user interaction tracing is off', () => {
    setup(false);

    expect(FakePerformanceObserver.instances).toHaveLength(0);
  });

  it('does not observe without Fabric', () => {
    delete RN_GLOBAL_OBJ.nativeFabricUIManager;

    setup();

    expect(FakePerformanceObserver.instances).toHaveLength(0);
  });

  it('does not observe on the web', () => {
    const originalOS = Platform.OS;
    Platform.OS = 'web';

    setup();
    Platform.OS = originalOS;

    expect(FakePerformanceObserver.instances).toHaveLength(0);
  });

  it('does not observe when the environment does not report event entries', () => {
    FakePerformanceObserver.supportedEntryTypes = ['mark'];

    setup();

    expect(FakePerformanceObserver.instances).toHaveLength(0);
  });
});
