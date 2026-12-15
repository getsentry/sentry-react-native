jest.mock('@sentry/core', () => {
  const actual = jest.requireActual('@sentry/core');
  return { ...actual, timestampInSeconds: jest.fn(actual.timestampInSeconds) };
});

import type { Event } from '@sentry/core';

import { getClient, startInactiveSpan, timestampInSeconds } from '@sentry/core';

import type { TestClient } from '../../../mocks/client';

import { stallTrackingIntegration } from '../../../../src/js/tracing/integrations/stalltracking';
import { setupTestClient } from '../../../mocks/client';

const START_SECONDS = 1_700_000_000;

describe('stallTrackingIntegration with the timer', () => {
  let nowSeconds: number;

  /** Moves the clock and runs the timer, which is late by `delayMs` after its 50 ms interval. */
  const runTimerLateBy = (delayMs: number): void => {
    nowSeconds += (50 + delayMs) / 1000;
    jest.advanceTimersByTime(50);
  };

  const sentTransaction = async (): Promise<Event | undefined> => {
    const client = getClient<TestClient>();
    await client?.flush();
    return client?.eventQueue.find(event => event.type === 'transaction');
  };

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['Date', 'performance'] });
    nowSeconds = START_SECONDS;
    (timestampInSeconds as jest.Mock).mockImplementation(() => nowSeconds);
    setupTestClient({
      enableStallTracking: true,
      enableAppStartTracking: false,
      integrations: [stallTrackingIntegration()],
    });
  });

  afterEach(async () => {
    (timestampInSeconds as jest.Mock).mockImplementation(jest.requireActual('@sentry/core').timestampInSeconds);
    jest.useRealTimers();
    await getClient()?.close();
  });

  it('measures the delays of the timer as stalls', async () => {
    const transaction = startInactiveSpan({ name: 'Screen', forceTransaction: true, startTime: START_SECONDS });

    runTimerLateBy(0);
    runTimerLateBy(300);
    runTimerLateBy(49);
    runTimerLateBy(100);
    transaction.end(nowSeconds);
    jest.useRealTimers();
    const event = await sentTransaction();

    expect(event?.measurements?.stall_count?.value).toBe(2);
    expect(event?.measurements?.stall_total_time?.value).toBeCloseTo(400, 3);
    expect(event?.measurements?.stall_longest_time?.value).toBeCloseTo(300, 3);
  });
});
