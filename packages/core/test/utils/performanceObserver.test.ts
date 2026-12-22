import type { Client } from '@sentry/core';

import { dateTimestampInSeconds, timestampInSeconds } from '@sentry/core';

import {
  observePerformanceEntries,
  supportsEntryTypes,
  supportsLongTasks,
} from '../../src/js/utils/performanceObserver';
import { RN_GLOBAL_OBJ } from '../../src/js/utils/worldwide';

type Entry = {
  name?: string;
  entryType?: string;
  startTime: number;
  duration: number;
  processingStart?: number;
  processingEnd?: number;
};

class FakePerformanceObserver {
  public static supportedEntryTypes: ReadonlyArray<string> | undefined = ['mark', 'measure', 'longtask'];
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

const PERFORMANCE_NOW_MS = 100_000;

describe('performanceObserver', () => {
  let closeCallbacks: Array<() => void>;
  let client: Client;

  const observer = (): FakePerformanceObserver => FakePerformanceObserver.instances[0]!;

  beforeEach(() => {
    jest.spyOn(performance, 'now').mockReturnValue(PERFORMANCE_NOW_MS);
    jest.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);

    FakePerformanceObserver.supportedEntryTypes = ['mark', 'measure', 'longtask'];
    FakePerformanceObserver.instances = [];
    RN_GLOBAL_OBJ.PerformanceObserver = FakePerformanceObserver;

    closeCallbacks = [];
    client = {
      on: jest.fn((hook: string, callback: () => void) => {
        if (hook === 'close') {
          closeCallbacks.push(callback);
        }
        return () => undefined;
      }),
    } as unknown as Client;
  });

  afterEach(() => {
    delete RN_GLOBAL_OBJ.PerformanceObserver;
    delete (RN_GLOBAL_OBJ as { RN$Bridgeless?: unknown }).RN$Bridgeless;
    jest.restoreAllMocks();
  });

  describe('supportsEntryTypes', () => {
    it('returns true when all the entry types are supported', () => {
      expect(supportsEntryTypes(['mark', 'measure'])).toBe(true);
    });

    it('returns false when one entry type is not supported', () => {
      FakePerformanceObserver.supportedEntryTypes = ['mark'];

      expect(supportsEntryTypes(['mark', 'measure'])).toBe(false);
    });

    it('returns false without PerformanceObserver', () => {
      delete RN_GLOBAL_OBJ.PerformanceObserver;

      expect(supportsEntryTypes(['mark'])).toBe(false);
    });

    it('returns false without supportedEntryTypes', () => {
      FakePerformanceObserver.supportedEntryTypes = undefined;

      expect(supportsEntryTypes(['mark'])).toBe(false);
    });

    it('returns false when reading supportedEntryTypes throws', () => {
      Object.defineProperty(RN_GLOBAL_OBJ, 'PerformanceObserver', {
        configurable: true,
        get: () => {
          throw new Error('Native module is missing');
        },
      });

      expect(supportsEntryTypes(['mark'])).toBe(false);

      Object.defineProperty(RN_GLOBAL_OBJ, 'PerformanceObserver', {
        configurable: true,
        writable: true,
        value: undefined,
      });
    });
  });

  describe('supportsLongTasks', () => {
    it('returns true on the bridgeless runtime', () => {
      RN_GLOBAL_OBJ.RN$Bridgeless = true;

      expect(supportsLongTasks()).toBe(true);
    });

    it('returns false without the bridgeless runtime', () => {
      expect(supportsLongTasks()).toBe(false);
    });
  });

  describe('observePerformanceEntries', () => {
    it('returns undefined without PerformanceObserver', () => {
      delete RN_GLOBAL_OBJ.PerformanceObserver;

      expect(observePerformanceEntries(client, 'Test', ['mark'], jest.fn())).toBeUndefined();
    });

    it('returns undefined when the observer fails to start', () => {
      RN_GLOBAL_OBJ.PerformanceObserver = class extends FakePerformanceObserver {
        public observe = jest.fn(() => {
          throw new Error('Unsupported type');
        });
      };

      expect(observePerformanceEntries(client, 'Test', ['mark'], jest.fn())).toBeUndefined();
    });

    it('observes each entry type with the buffered entries', () => {
      observePerformanceEntries(client, 'Test', ['mark', 'measure'], jest.fn());

      expect(observer().observe).toHaveBeenCalledWith({ type: 'mark', buffered: true });
      expect(observer().observe).toHaveBeenCalledWith({ type: 'measure', buffered: true });
    });

    it('passes the duration threshold to the observer', () => {
      observePerformanceEntries(client, 'Test', ['event'], jest.fn(), { durationThreshold: 16 });

      expect(observer().observe).toHaveBeenCalledWith({ type: 'event', buffered: true, durationThreshold: 16 });
    });

    it('converts the processing times of event entries to the SDK clock', () => {
      const onEntries = jest.fn();
      observePerformanceEntries(client, 'Test', ['event'], onEntries);

      observer().emit({
        name: 'touchstart',
        entryType: 'event',
        startTime: PERFORMANCE_NOW_MS - 2_000,
        duration: 150,
        processingStart: PERFORMANCE_NOW_MS - 1_900,
        processingEnd: PERFORMANCE_NOW_MS - 1_850,
      });

      expect(onEntries).toHaveBeenCalledWith(
        [
          expect.objectContaining({
            processingStart: expect.closeTo(timestampInSeconds() - 1.9, 6),
            processingEnd: expect.closeTo(timestampInSeconds() - 1.85, 6),
          }),
        ],
        false,
      );
    });

    it('converts the delivered entries to the SDK clock', () => {
      const onEntries = jest.fn();
      observePerformanceEntries(client, 'Test', ['mark'], onEntries);

      observer().emit({ name: 'a', entryType: 'mark', startTime: PERFORMANCE_NOW_MS - 2_000, duration: 5 });

      expect(onEntries).toHaveBeenCalledWith(
        [
          {
            name: 'a',
            entryType: 'mark',
            startTimestamp: expect.closeTo(timestampInSeconds() - 2, 6),
            startDateTimestamp: expect.closeTo(dateTimestampInSeconds() - 2, 6),
            durationMs: 5,
          },
        ],
        false,
      );
    });

    it('uses empty strings for missing names and entry types', () => {
      const onEntries = jest.fn();
      observePerformanceEntries(client, 'Test', ['mark'], onEntries);

      observer().emit({ startTime: PERFORMANCE_NOW_MS, duration: 0 });

      expect(onEntries).toHaveBeenCalledWith([expect.objectContaining({ name: '', entryType: '' })], false);
    });

    it('passes the entries that are not delivered yet as pending', () => {
      const onEntries = jest.fn();
      const readPending = observePerformanceEntries(client, 'Test', ['mark'], onEntries);
      observer().takeRecords.mockReturnValue([
        { name: 'pending', entryType: 'mark', startTime: PERFORMANCE_NOW_MS, duration: 0 },
      ]);

      readPending!();

      expect(observer().takeRecords).toHaveBeenCalledTimes(1);
      expect(onEntries).toHaveBeenCalledWith([expect.objectContaining({ name: 'pending' })], true);
    });

    it('does not throw when reading the pending entries fails', () => {
      const readPending = observePerformanceEntries(client, 'Test', ['mark'], jest.fn());
      observer().takeRecords.mockImplementation(() => {
        throw new Error('Native call failed');
      });

      expect(() => readPending!()).not.toThrow();
    });

    it('disconnects the observer when the client closes', () => {
      observePerformanceEntries(client, 'Test', ['mark'], jest.fn());

      closeCallbacks.forEach(callback => callback());

      expect(observer().disconnect).toHaveBeenCalledTimes(1);
    });
  });
});
