import { forceWallClockTimestamps } from '../../src/js/utils/performanceclock';

const NOW = 1_700_000_000_000;
const originalPerformance = (globalThis as { performance?: unknown }).performance;

const setPerformance = (value: unknown): void => {
  (globalThis as { performance?: unknown }).performance = value;
};

const getPerformance = (): { timeOrigin?: number } | undefined =>
  (globalThis as { performance?: { timeOrigin?: number } }).performance;

beforeEach(() => {
  jest.spyOn(Date, 'now').mockReturnValue(NOW);
});

afterEach(() => {
  if (originalPerformance !== undefined) {
    setPerformance(originalPerformance);
  } else {
    delete (globalThis as { performance?: unknown }).performance;
  }
  jest.restoreAllMocks();
});

describe('forceWallClockTimestamps', () => {
  it('neutralizes a timeOrigin that matches Date.now()', () => {
    setPerformance({ now: () => 5000, timeOrigin: NOW - 5000 });

    forceWallClockTimestamps();

    expect(getPerformance()?.timeOrigin).toBe(0);
  });

  it('does nothing when performance is missing', () => {
    delete (globalThis as { performance?: unknown }).performance;

    forceWallClockTimestamps();

    expect(getPerformance()).toBeUndefined();
  });

  it('does nothing when timeOrigin is missing', () => {
    setPerformance({ now: () => 1000 });

    forceWallClockTimestamps();

    expect(getPerformance()?.timeOrigin).toBeUndefined();
  });

  it('does not throw when timeOrigin cannot be redefined', () => {
    const performance = { now: () => 1000 };
    Object.defineProperty(performance, 'timeOrigin', { configurable: false, value: 100 });
    setPerformance(performance);

    expect(() => forceWallClockTimestamps()).not.toThrow();
    expect(getPerformance()?.timeOrigin).toBe(100);
  });
});

// `jest.isolateModules` gives each case a fresh `@sentry/core`, which caches its clock on the first
// `timestampInSeconds()` call.
describe('forceWallClockTimestamps against the real @sentry/core timestampInSeconds', () => {
  const SLEEP_MS = 107_500;

  const requireFreshTimestampInSeconds = (): (() => number) => {
    let timestampInSeconds!: () => number;
    jest.isolateModules(() => {
      timestampInSeconds = require('@sentry/core').timestampInSeconds;
    });
    return timestampInSeconds;
  };

  beforeEach(() => {
    // The clocks matched at start, then performance.now() stopped for SLEEP_MS while the device slept.
    setPerformance({ now: () => 5000 - SLEEP_MS, timeOrigin: NOW - 5000 });
  });

  it('reproduces the bug: after a sleep the performance clock lags Date.now()', () => {
    const timestampInSeconds = requireFreshTimestampInSeconds();

    expect(timestampInSeconds()).toBeCloseTo((NOW - SLEEP_MS) / 1000, 5);
  });

  it('makes @sentry/core use Date.now() when it runs before the first timestamp', () => {
    forceWallClockTimestamps();

    const timestampInSeconds = requireFreshTimestampInSeconds();

    expect(timestampInSeconds()).toBeCloseTo(NOW / 1000, 5);
  });

  it('still works when @sentry/core is imported before it runs', () => {
    jest.isolateModules(() => {
      const { timestampInSeconds } = require('@sentry/core');

      forceWallClockTimestamps();

      expect(timestampInSeconds()).toBeCloseTo(NOW / 1000, 5);
    });
  });

  it('cannot change the clock after the first timestamp', () => {
    const timestampInSeconds = requireFreshTimestampInSeconds();
    expect(timestampInSeconds()).toBeCloseTo((NOW - SLEEP_MS) / 1000, 5);

    forceWallClockTimestamps();

    expect(timestampInSeconds()).toBeCloseTo((NOW - SLEEP_MS) / 1000, 5);
  });
});
