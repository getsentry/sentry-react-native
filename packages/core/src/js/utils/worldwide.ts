import type { InternalGlobal } from '@sentry/core';
import type { ErrorUtils } from 'react-native';

import { GLOBAL_OBJ } from '@sentry/core';

import type { ReactNativeOptions } from '../options';
import type { ExpoGlobalObject } from './expoglobalobject';

export interface HermesPromiseRejectionTrackingOptions {
  allRejections: boolean;
  onUnhandled: (id: string, error: unknown) => void;
  onHandled: (id: string) => void;
}

/** Internal Global object interface with common and Sentry specific properties */
export interface ReactNativeInternalGlobal extends InternalGlobal {
  __sentry_rn_v4_registered?: boolean;
  __sentry_rn_v5_registered?: boolean;
  HermesInternal?: {
    getRuntimeProperties?: () => Record<string, string | undefined>;
    enablePromiseRejectionTracker?: (options: HermesPromiseRejectionTrackingOptions) => void;
    hasPromise?: () => boolean;
  };
  Promise: unknown;
  __turboModuleProxy: unknown;
  RN$Bridgeless: unknown;
  /** Old Architecture JSI host-object backing `NativeModules`; not enumerable. */
  nativeModuleProxy?: unknown;
  nativeFabricUIManager: unknown;
  ErrorUtils?: ErrorUtils;
  expo?: ExpoGlobalObject;
  XMLHttpRequest?: typeof XMLHttpRequest;
  process?: {
    env?: {
      ___SENTRY_METRO_DEV_SERVER___?: string;
    };
  };
  __BUNDLE_START_TIME__?: number;
  nativePerformanceNow?: () => number;
  TextEncoder?: TextEncoder;
  PerformanceObserver?: PerformanceObserver;
  performance?: { now(): number; measure?: (name: string, ...rest: unknown[]) => unknown };
  alert?: (message: string) => void;
  __SENTRY_OPTIONS__?: ReactNativeOptions;
  SENTRY_RELEASE?: {
    /** Used by Sentry Webpack Plugin, not used by RN, only to silence TS */
    id?: string;
    name?: string;
    version?: string;
  };
}

type TextEncoder = {
  new (): {
    encode(input?: string): Uint8Array;
  };
};

export type RawPerformanceEntry = {
  name?: string;
  entryType?: string;
  startTime: number;
  duration: number;
  processingStart?: number;
  processingEnd?: number;
};

type PerformanceObserver = {
  new (callback: (list: { getEntries(): ReadonlyArray<RawPerformanceEntry> }) => void): {
    observe(options: { type: string; buffered?: boolean; durationThreshold?: number }): void;
    takeRecords(): ReadonlyArray<RawPerformanceEntry>;
    disconnect(): void;
  };
  supportedEntryTypes?: ReadonlyArray<string>;
};

/** Get's the global object for the current JavaScript runtime */
export const RN_GLOBAL_OBJ = GLOBAL_OBJ as ReactNativeInternalGlobal;
