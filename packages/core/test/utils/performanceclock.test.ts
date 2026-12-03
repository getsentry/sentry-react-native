const NOW = 1_700_000_000_000;
const SLEEP_MS = 107_500;
const originalPerformance = (globalThis as { performance?: unknown }).performance;

const setPerformance = (value: unknown): void => {
  (globalThis as { performance?: unknown }).performance = value;
};

const getPerformance = (): { timeOrigin?: number } | undefined =>
  (globalThis as { performance?: { timeOrigin?: number } }).performance;

// `@sentry/core` caches its clock on the first `timestampInSeconds()` call, so every case loads a
// fresh `@sentry/core` and `performanceclock` from the same isolated module registry.
const loadFreshModules = (): {
  forceWallClockTimestamps: () => void;
  timestampInSeconds: () => number;
} => {
  let modules!: ReturnType<typeof loadFreshModules>;
  jest.isolateModules(() => {
    modules = {
      forceWallClockTimestamps: require('../../src/js/utils/performanceclock').forceWallClockTimestamps,
      timestampInSeconds: require('@sentry/core').timestampInSeconds,
    };
  });
  return modules;
};

// The clocks matched at start, then performance.now() stopped for SLEEP_MS while the device slept.
class SleptPerformance {
  public now(): number {
    return 5000 - SLEEP_MS;
  }

  public get timeOrigin(): number {
    return NOW - 5000;
  }
}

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
  it('reproduces the bug: after a sleep the performance clock lags Date.now()', () => {
    setPerformance(new SleptPerformance());
    const { timestampInSeconds } = loadFreshModules();

    expect(timestampInSeconds()).toBeCloseTo((NOW - SLEEP_MS) / 1000, 5);
  });

  it('makes @sentry/core use Date.now() and keeps the timeOrigin getter of the app', () => {
    const performance = new SleptPerformance();
    setPerformance(performance);
    const { forceWallClockTimestamps, timestampInSeconds } = loadFreshModules();

    forceWallClockTimestamps();

    expect(timestampInSeconds()).toBeCloseTo(NOW / 1000, 5);
    expect(Object.getOwnPropertyDescriptor(performance, 'timeOrigin')).toBeUndefined();
    expect(performance.timeOrigin).toBe(NOW - 5000);
  });

  it('restores a timeOrigin that is an own property', () => {
    setPerformance({ now: () => 5000 - SLEEP_MS, timeOrigin: NOW - 5000 });
    const { forceWallClockTimestamps, timestampInSeconds } = loadFreshModules();

    forceWallClockTimestamps();

    expect(timestampInSeconds()).toBeCloseTo(NOW / 1000, 5);
    expect(getPerformance()?.timeOrigin).toBe(NOW - 5000);
  });

  it('cannot change the clock after the first timestamp', () => {
    setPerformance(new SleptPerformance());
    const { forceWallClockTimestamps, timestampInSeconds } = loadFreshModules();
    expect(timestampInSeconds()).toBeCloseTo((NOW - SLEEP_MS) / 1000, 5);

    forceWallClockTimestamps();

    expect(timestampInSeconds()).toBeCloseTo((NOW - SLEEP_MS) / 1000, 5);
  });

  it('does nothing when performance is missing', () => {
    delete (globalThis as { performance?: unknown }).performance;
    const { forceWallClockTimestamps } = loadFreshModules();

    expect(() => forceWallClockTimestamps()).not.toThrow();
    expect(getPerformance()).toBeUndefined();
  });

  it('does nothing when timeOrigin is missing', () => {
    setPerformance({ now: () => 1000 });
    const { forceWallClockTimestamps } = loadFreshModules();

    forceWallClockTimestamps();

    expect(getPerformance()).not.toHaveProperty('timeOrigin');
  });

  it('keeps the performance clock when timeOrigin cannot be redefined', () => {
    const performance = { now: () => 1000 };
    Object.defineProperty(performance, 'timeOrigin', { configurable: false, value: 100 });
    setPerformance(performance);
    const { forceWallClockTimestamps, timestampInSeconds } = loadFreshModules();

    expect(() => forceWallClockTimestamps()).not.toThrow();
    expect(getPerformance()?.timeOrigin).toBe(100);
    expect(timestampInSeconds()).toBeCloseTo(1.1, 5);
  });
});
