import type {
  Event,
  EventEnvelope,
  EventItem,
  LogEnvelope,
  LogSeverityLevel,
  MetricEnvelope,
  MetricType,
  SeverityLevel,
} from '@sentry/core';

import { createEnvelope, debug } from '@sentry/core';
import * as RN from 'react-native';

import type { Spec } from '../src/js/NativeRNSentry';
import type { ReactNativeOptions } from '../src/js/options';

import { base64StringFromByteArray, utf8ToBytes } from '../src/js/vendor';
import { NATIVE } from '../src/js/wrapper';

const VALID_DSN = 'https://key@sentry.io/123';

jest.mock('react-native', () => {
  let initPayload: ReactNativeOptions | null = null;

  const RNSentry: Spec = {
    addBreadcrumb: jest.fn(),
    captureEnvelope: jest.fn(),
    clearBreadcrumbs: jest.fn(),
    crashedLastRun: jest.fn(),
    crash: jest.fn(),
    fetchNativeDeviceContexts: jest.fn(() =>
      Promise.resolve({
        someContext: {
          someValue: 0,
        },
      }),
    ),
    fetchNativeRelease: jest.fn(() =>
      Promise.resolve({
        build: '1.0.0.1',
        id: 'test-mock',
        version: '1.0.0',
      }),
    ),
    setContext: jest.fn(),
    removeContext: jest.fn(),
    setExtra: jest.fn(),
    setTag: jest.fn(),
    addFeatureFlag: jest.fn(),
    clearFeatureFlags: jest.fn(),
    setUser: jest.fn(() => {
      return;
    }),
    initNativeSdk: jest.fn(options => {
      initPayload = options;

      return Promise.resolve(true);
    }),
    closeNativeSdk: jest.fn(() => Promise.resolve()),
    // @ts-expect-error for testing.
    _getLastPayload: () => ({ initPayload }),
    startProfiling: jest.fn(),
    stopProfiling: jest.fn(),
    pauseAppHangTracking: jest.fn(),
    resumeAppHangTracking: jest.fn(),
    startJsHangTracking: jest.fn(),
    stopJsHangTracking: jest.fn(),
    setAttachJsHangFlamegraph: jest.fn(),
    startReplay: jest.fn(() => Promise.resolve()),
    startReplayBuffering: jest.fn(() => Promise.resolve()),
    stopReplay: jest.fn(() => Promise.resolve()),
    pauseReplay: jest.fn(() => Promise.resolve()),
    resumeReplay: jest.fn(() => Promise.resolve()),
    pauseReplayTouchTracking: jest.fn(() => Promise.resolve()),
    resumeReplayTouchTracking: jest.fn(() => Promise.resolve()),
    flushReplay: jest.fn(() => Promise.resolve()),
    registerReplayTraceId: jest.fn(),
    startProfiler: jest.fn(() => Promise.resolve('profiler-id')),
    stopProfiler: jest.fn(() => Promise.resolve()),
    getCurrentThreadId: jest.fn(() => '1234'),
  };

  return {
    NativeModules: {
      RNSentry,
    },
    Platform: {
      OS: 'ios',
    },
  };
});

const RNSentry = RN.NativeModules.RNSentry as Spec;

const callAllScopeMethods = () => {
  NATIVE.addBreadcrumb({
    message: 'test',
    data: {
      map: { a: 1 },
      array: [1, 2, 3],
      unique: 123,
    },
  });
  NATIVE.clearBreadcrumbs();
  NATIVE.setUser({
    id: 'setUser',
  });
  NATIVE.setTag('key', 'value');
  NATIVE.setContext('key', {
    value: 'value',
    data: {
      map: { a: 1 },
      array: [1, 2, 3],
      unique: 123,
    },
  });
  NATIVE.setExtra('key', 'value');
};

describe('Tests Native Wrapper', () => {
  beforeEach(() => {
    NATIVE.platform = 'ios';
    NATIVE.enableNative = true;
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('startWithOptions', () => {
    test('calls native module', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(RNSentry.initNativeSdk).toHaveBeenCalled();
    });

    test('warns if there is no dsn', async () => {
      debug.warn = jest.fn();

      await NATIVE.initNativeSdk({
        enableNative: true,
        defaultSidecarUrl: undefined,
        devServerUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(RNSentry.initNativeSdk).not.toHaveBeenCalled();
      expect(debug.warn).toHaveBeenLastCalledWith(
        'Warning: No DSN was provided. The Sentry SDK will be disabled. Native SDK will also not be initalized.',
      );
    });

    test('trims whitespace from dsn and warns', async () => {
      debug.warn = jest.fn();

      await NATIVE.initNativeSdk({
        dsn: `  ${VALID_DSN}  `,
        enableNative: true,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(debug.warn).toHaveBeenCalledWith(
        'The DSN contains whitespace which can cause native crashes. Whitespace has been trimmed.',
      );
      expect(RNSentry.initNativeSdk).toHaveBeenCalled();
      const initParameter = (RNSentry.initNativeSdk as jest.MockedFunction<any>).mock.calls[0][0];
      expect(initParameter.dsn).toBe(VALID_DSN);
    });

    test('does not call native module with enableNative: false', async () => {
      debug.warn = jest.fn();

      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: false,
        enableNativeNagger: true,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(RNSentry.initNativeSdk).not.toHaveBeenCalled();
      expect(NATIVE.enableNative).toBe(false);
      expect(debug.warn).toHaveBeenLastCalledWith('Note: Native Sentry SDK is disabled.');
    });

    test('forwards anrProfilingSampleRate to the Native SDK', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        autoInitializeNativeSdk: true,
        anrProfilingSampleRate: 0.5,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(RNSentry.initNativeSdk).toHaveBeenCalled();
      // @ts-expect-error mock value
      const initParameter = RNSentry.initNativeSdk.mock.calls[0][0];
      expect(initParameter.anrProfilingSampleRate).toBe(0.5);
    });

    test('forwards enableNetworkBreadcrumbs to the Native SDK', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        autoInitializeNativeSdk: true,
        enableNetworkBreadcrumbs: false,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(RNSentry.initNativeSdk).toHaveBeenCalled();
      // @ts-expect-error mock value
      const initParameter = RNSentry.initNativeSdk.mock.calls[0][0];
      expect(initParameter.enableNetworkBreadcrumbs).toBe(false);
    });

    test('forwards enableNetworkEventBreadcrumbs to the Native SDK', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        autoInitializeNativeSdk: true,
        enableNetworkEventBreadcrumbs: false,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(RNSentry.initNativeSdk).toHaveBeenCalled();
      // @ts-expect-error mock value
      const initParameter = RNSentry.initNativeSdk.mock.calls[0][0];
      expect(initParameter.enableNetworkEventBreadcrumbs).toBe(false);
    });

    test('forwards enableAutoBreadcrumbTracking to the Native SDK', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        autoInitializeNativeSdk: true,
        enableAutoBreadcrumbTracking: false,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(RNSentry.initNativeSdk).toHaveBeenCalled();
      // @ts-expect-error mock value
      const initParameter = RNSentry.initNativeSdk.mock.calls[0][0];
      expect(initParameter.enableAutoBreadcrumbTracking).toBe(false);
    });

    test('forwards the Android breadcrumb off-switches to the Native SDK', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        autoInitializeNativeSdk: true,
        enableActivityLifecycleBreadcrumbs: false,
        enableAppLifecycleBreadcrumbs: false,
        enableSystemEventBreadcrumbs: false,
        enableAppComponentBreadcrumbs: false,
        enableUserInteractionBreadcrumbs: false,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(RNSentry.initNativeSdk).toHaveBeenCalled();
      // @ts-expect-error mock value
      const initParameter = RNSentry.initNativeSdk.mock.calls[0][0];
      expect(initParameter.enableActivityLifecycleBreadcrumbs).toBe(false);
      expect(initParameter.enableAppLifecycleBreadcrumbs).toBe(false);
      expect(initParameter.enableSystemEventBreadcrumbs).toBe(false);
      expect(initParameter.enableAppComponentBreadcrumbs).toBe(false);
      expect(initParameter.enableUserInteractionBreadcrumbs).toBe(false);
    });

    test('forwards reportAccessibilityIdentifier to the Native SDK', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        autoInitializeNativeSdk: true,
        reportAccessibilityIdentifier: false,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(RNSentry.initNativeSdk).toHaveBeenCalled();
      // @ts-expect-error mock value
      const initParameter = RNSentry.initNativeSdk.mock.calls[0][0];
      expect(initParameter.reportAccessibilityIdentifier).toBe(false);
    });

    test('forwards enableMetricKitRawPayload to the Native SDK', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        autoInitializeNativeSdk: true,
        enableMetricKitRawPayload: true,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(RNSentry.initNativeSdk).toHaveBeenCalled();
      // @ts-expect-error mock value
      const initParameter = RNSentry.initNativeSdk.mock.calls[0][0];
      expect(initParameter.enableMetricKitRawPayload).toBe(true);
    });

    test('forwards metricKitHangReportingMode to the Native SDK', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        autoInitializeNativeSdk: true,
        metricKitHangReportingMode: 'flamegraphAttachment',
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(RNSentry.initNativeSdk).toHaveBeenCalled();
      // @ts-expect-error mock value
      const initParameter = RNSentry.initNativeSdk.mock.calls[0][0];
      expect(initParameter.metricKitHangReportingMode).toBe('flamegraphAttachment');
    });

    test('forwards enablePreWarmedAppStartTracing to the Native SDK', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        autoInitializeNativeSdk: true,
        enablePreWarmedAppStartTracing: false,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(RNSentry.initNativeSdk).toHaveBeenCalled();
      // @ts-expect-error mock value
      const initParameter = RNSentry.initNativeSdk.mock.calls[0][0];
      expect(initParameter.enablePreWarmedAppStartTracing).toBe(false);
    });

    test('does not pass webViewTracing to the Native SDK', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        autoInitializeNativeSdk: true,
        webViewTracing: { allowedHosts: ['example.com', 'app.example.org'] },
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(RNSentry.initNativeSdk).toHaveBeenCalled();
      // @ts-expect-error mock value
      const initParameter = RNSentry.initNativeSdk.mock.calls[0][0];
      // Applied in JS: the native SDKs' automatic WebView propagation must stay off.
      expect(initParameter).not.toHaveProperty('webViewTracing');
    });

    test('filter beforeSend when initializing Native SDK', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        autoInitializeNativeSdk: true,
        beforeSend: jest.fn(),
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(RNSentry.initNativeSdk).toHaveBeenCalled();
      // @ts-expect-error mock value
      const initParameter = RNSentry.initNativeSdk.mock.calls[0][0];
      expect(initParameter).not.toHaveProperty('beforeSend');
      expect(NATIVE.enableNative).toBe(true);
    });

    test('filter JS hang tracking options when initializing Native SDK', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        autoInitializeNativeSdk: true,
        enableJsHangTracking: true,
        jsHangTimeoutInterval: 3,
        attachJsHangFlamegraph: true,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      // @ts-expect-error mock value
      const initParameter = RNSentry.initNativeSdk.mock.calls[0][0];
      expect(initParameter).not.toHaveProperty('enableJsHangTracking');
      expect(initParameter).not.toHaveProperty('jsHangTimeoutInterval');
      expect(initParameter).not.toHaveProperty('attachJsHangFlamegraph');
    });

    test('filter beforeBreadcrumb when initializing Native SDK', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        autoInitializeNativeSdk: true,
        beforeBreadcrumb: jest.fn(),
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(RNSentry.initNativeSdk).toHaveBeenCalled();
      // @ts-expect-error mock value
      const initParameter = RNSentry.initNativeSdk.mock.calls[0][0];
      expect(initParameter).not.toHaveProperty('beforeBreadcrumb');
      expect(NATIVE.enableNative).toBe(true);
    });

    test('filter beforeSendTransaction when initializing Native SDK', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        autoInitializeNativeSdk: true,
        beforeSendTransaction: jest.fn(),
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(RNSentry.initNativeSdk).toHaveBeenCalled();
      // @ts-expect-error mock value
      const initParameter = RNSentry.initNativeSdk.mock.calls[0][0];
      expect(initParameter).not.toHaveProperty('beforeSendTransaction');
      expect(NATIVE.enableNative).toBe(true);
    });

    test('filter beforeSendMetric when initializing Native SDK', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        autoInitializeNativeSdk: true,
        beforeSendMetric: jest.fn(),
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(RNSentry.initNativeSdk).toHaveBeenCalled();
      // @ts-expect-error mock value
      const initParameter = RNSentry.initNativeSdk.mock.calls[0][0];
      expect(initParameter).not.toHaveProperty('beforeSendMetric');
      expect(NATIVE.enableNative).toBe(true);
    });

    test('filter beforeSendLog when initializing Native SDK', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        autoInitializeNativeSdk: true,
        beforeSendLog: jest.fn(),
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(RNSentry.initNativeSdk).toHaveBeenCalled();
      // @ts-expect-error mock value
      const initParameter = RNSentry.initNativeSdk.mock.calls[0][0];
      expect(initParameter).not.toHaveProperty('beforeSendLog');
      expect(NATIVE.enableNative).toBe(true);
    });

    test('filter beforeSendSpan when initializing Native SDK', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        autoInitializeNativeSdk: true,
        beforeSendSpan: jest.fn(),
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(RNSentry.initNativeSdk).toHaveBeenCalled();
      // @ts-expect-error mock value
      const initParameter = RNSentry.initNativeSdk.mock.calls[0][0];
      expect(initParameter).not.toHaveProperty('beforeSendSpan');
      expect(NATIVE.enableNative).toBe(true);
    });

    test('filter every function option when initializing Native SDK', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        autoInitializeNativeSdk: true,
        onReady: jest.fn(),
        onNativeLog: jest.fn(),
        tracesSampler: jest.fn(),
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(RNSentry.initNativeSdk).toHaveBeenCalled();
      // @ts-expect-error mock value
      const initParameter = RNSentry.initNativeSdk.mock.calls[0][0];
      expect(Object.values(initParameter).every(value => typeof value !== 'function')).toBe(true);
      expect(NATIVE.enableNative).toBe(true);
    });

    test('passes sdkVersion to native SDK', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        autoInitializeNativeSdk: true,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(RNSentry.initNativeSdk).toHaveBeenCalled();
      // @ts-expect-error mock value
      const initParameter = RNSentry.initNativeSdk.mock.calls[0][0];
      expect(initParameter).toHaveProperty('sdkVersion');
      expect(typeof initParameter.sdkVersion).toBe('string');
    });

    test('passes attachAllThreads to native SDK', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        autoInitializeNativeSdk: true,
        attachAllThreads: true,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(RNSentry.initNativeSdk).toHaveBeenCalled();
      // @ts-expect-error mock value
      const initParameter = RNSentry.initNativeSdk.mock.calls[0][0];
      expect(initParameter).toHaveProperty('attachAllThreads', true);
    });

    test('filter integrations when initializing Native SDK', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        autoInitializeNativeSdk: true,
        integrations: [],
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(RNSentry.initNativeSdk).toHaveBeenCalled();
      // @ts-expect-error mock value
      const initParameter = RNSentry.initNativeSdk.mock.calls[0][0];
      expect(initParameter).not.toHaveProperty('integrations');
      expect(NATIVE.enableNative).toBe(true);
    });

    test('passes enableMetricKit to the Native SDK when set', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        autoInitializeNativeSdk: true,
        enableMetricKit: true,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(RNSentry.initNativeSdk).toHaveBeenCalled();
      // @ts-expect-error mock value
      const initParameter = RNSentry.initNativeSdk.mock.calls[0][0];
      expect(initParameter).toEqual(expect.objectContaining({ enableMetricKit: true }));
      expect(NATIVE.enableNative).toBe(true);
    });

    test('does not pass enableMetricKit to the Native SDK when not set', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        autoInitializeNativeSdk: true,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(RNSentry.initNativeSdk).toHaveBeenCalled();
      // @ts-expect-error mock value
      const initParameter = RNSentry.initNativeSdk.mock.calls[0][0];
      expect(initParameter).not.toHaveProperty('enableMetricKit');
      expect(NATIVE.enableNative).toBe(true);
    });

    test('passes enableMemoryIntrospection to the Native SDK when set', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        autoInitializeNativeSdk: true,
        enableMemoryIntrospection: true,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(RNSentry.initNativeSdk).toHaveBeenCalled();
      // @ts-expect-error mock value
      const initParameter = RNSentry.initNativeSdk.mock.calls[0][0];
      expect(initParameter).toEqual(expect.objectContaining({ enableMemoryIntrospection: true }));
      expect(NATIVE.enableNative).toBe(true);
    });

    test('does not pass enableMemoryIntrospection to the Native SDK when not set', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        autoInitializeNativeSdk: true,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(RNSentry.initNativeSdk).toHaveBeenCalled();
      // @ts-expect-error mock value
      const initParameter = RNSentry.initNativeSdk.mock.calls[0][0];
      expect(initParameter).not.toHaveProperty('enableMemoryIntrospection');
      expect(NATIVE.enableNative).toBe(true);
    });

    test('does not initialize with autoInitializeNativeSdk: false', async () => {
      NATIVE.enableNative = false;
      debug.warn = jest.fn();

      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        autoInitializeNativeSdk: false,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(RNSentry.initNativeSdk).not.toHaveBeenCalled();
      expect(NATIVE.enableNative).toBe(true);

      // Test that native bridge methods will go through
      callAllScopeMethods();
      expect(RNSentry.addBreadcrumb).toHaveBeenCalledWith({
        message: 'test',
        data: {
          map: { a: 1 },
          array: [1, 2, 3],
          unique: 123,
        },
      });
      expect(RNSentry.clearBreadcrumbs).toHaveBeenCalled();
      expect(RNSentry.setUser).toHaveBeenCalledWith(
        {
          id: 'setUser',
        },
        {},
      );
      expect(RNSentry.setTag).toHaveBeenCalledWith('key', 'value');
      expect(RNSentry.setContext).toHaveBeenCalledWith('key', {
        value: 'value',
        data: {
          map: { a: 1 },
          array: [1, 2, 3],
          unique: 123,
        },
      });
      expect(RNSentry.setExtra).toHaveBeenCalledWith('key', 'value');
    });

    test('enableNative: false takes precedence over autoInitializeNativeSdk: false', async () => {
      debug.warn = jest.fn();

      await NATIVE.initNativeSdk({
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
        dsn: VALID_DSN,
        enableNative: false,
        autoInitializeNativeSdk: false,
      });

      expect(RNSentry.initNativeSdk).not.toHaveBeenCalled();
      expect(NATIVE.enableNative).toBe(false);

      // Test that native bridge methods will NOT go through
      callAllScopeMethods();
      expect(RNSentry.addBreadcrumb).not.toHaveBeenCalled();
      expect(RNSentry.clearBreadcrumbs).not.toHaveBeenCalled();
      expect(RNSentry.setUser).not.toHaveBeenCalled();
      expect(RNSentry.setTag).not.toHaveBeenCalled();
      expect(RNSentry.setContext).not.toHaveBeenCalled();
      expect(RNSentry.setExtra).not.toHaveBeenCalled();
    });

    test('sets ignoreErrorsStr and ignoreErrorsRegex correctly when ignoreErrors contains strings and regex', async () => {
      const regex1 = /foo/;
      const regex2 = new RegExp('bar');
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        ignoreErrors: ['string1', regex1, 'string2', regex2],
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });
      expect(RNSentry.initNativeSdk).toHaveBeenCalled();
      const initParameter = (RNSentry.initNativeSdk as jest.MockedFunction<any>).mock.calls[0][0];
      expect(initParameter.ignoreErrorsStr).toEqual(['string1', 'string2']);
      expect(initParameter.ignoreErrorsRegex).toEqual([regex1.source, regex2.source]);
    });

    test('does not set ignoreErrorsStr or ignoreErrorsRegex if ignoreErrors is not provided', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });
      expect(RNSentry.initNativeSdk).toHaveBeenCalled();
      const initParameter = (RNSentry.initNativeSdk as jest.MockedFunction<any>).mock.calls[0][0];
      expect(initParameter.ignoreErrorsStr).toBeUndefined();
      expect(initParameter.ignoreErrorsRegex).toBeUndefined();
    });

    test('does not set enableLogs when option is undefined', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        autoInitializeNativeSdk: true,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(RNSentry.initNativeSdk).toHaveBeenCalled();
      const initParameter = (RNSentry.initNativeSdk as jest.MockedFunction<any>).mock.calls[0][0];
      expect(initParameter.enableLogs).toBeUndefined();
    });

    it.each([
      ['without logsOrigin', undefined, true],
      ['with logsOrigin set to Native', 'native' as const, true],
      ['with logsOrigin set to all', 'all' as const, true],
      ['with logsOrigin set to JS', 'js' as const, false],
    ])('handles enableLogs %s', async (_description, logsOrigin, expectedEnableLogs) => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        autoInitializeNativeSdk: true,
        enableLogs: true,
        ...(logsOrigin !== undefined ? { logsOrigin } : {}),
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(RNSentry.initNativeSdk).toHaveBeenCalled();
      const initParameter = (RNSentry.initNativeSdk as jest.MockedFunction<any>).mock.calls[0][0];
      expect(initParameter.enableLogs).toBe(expectedEnableLogs);
      expect(initParameter.logsOrigin).toBeUndefined();
    });

    test('passes strictTraceContinuation option to native SDK', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        autoInitializeNativeSdk: true,
        strictTraceContinuation: true,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(RNSentry.initNativeSdk).toHaveBeenCalled();
      const initParameter = (RNSentry.initNativeSdk as jest.MockedFunction<any>).mock.calls[0][0];
      expect(initParameter.strictTraceContinuation).toBe(true);
    });

    test('passes screenshot options to native SDK', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        autoInitializeNativeSdk: true,
        screenshot: {
          maskAllText: false,
          maskAllImages: true,
          maskedViewClasses: ['com.example.MyView'],
          unmaskedViewClasses: ['com.example.SafeView'],
        },
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(RNSentry.initNativeSdk).toHaveBeenCalled();
      const initParameter = (RNSentry.initNativeSdk as jest.MockedFunction<any>).mock.calls[0][0];
      expect(initParameter.screenshot).toEqual({
        maskAllText: false,
        maskAllImages: true,
        maskedViewClasses: ['com.example.MyView'],
        unmaskedViewClasses: ['com.example.SafeView'],
      });
    });

    test('passes orgId option to native SDK', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        autoInitializeNativeSdk: true,
        orgId: '12345',
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      expect(RNSentry.initNativeSdk).toHaveBeenCalled();
      const initParameter = (RNSentry.initNativeSdk as jest.MockedFunction<any>).mock.calls[0][0];
      expect(initParameter.orgId).toBe('12345');
    });
  });

  describe('sendEnvelope', () => {
    test('calls only captureEnvelope', async () => {
      const event = {
        event_id: 'event0',
        message: 'test',
        sdk: {
          name: 'test-sdk-name',
          version: '2.1.3',
        },
      };

      const env = createEnvelope<EventEnvelope>({ event_id: event.event_id, sent_at: '123' }, [
        [{ type: 'event' }, event] as EventItem,
      ]);

      await NATIVE.sendEnvelope(env);

      expect(RNSentry.captureEnvelope).toHaveBeenCalledWith(
        base64StringFromByteArray(
          utf8ToBytes(
            '{"event_id":"event0","sent_at":"123"}\n' +
              '{"type":"event","content_type":"application/json","length":87}\n' +
              '{"event_id":"event0","message":"test","sdk":{"name":"test-sdk-name","version":"2.1.3"}}\n',
          ),
        ),
        { hardCrashed: false },
      );
    });
    test('serializes class instances', async () => {
      class TestInstance {
        value: number = 0;
        method = (): null => null;
      }

      const event = {
        event_id: 'event0',
        sdk: {
          name: 'test-sdk-name',
          version: '2.1.3',
        },
        instance: new TestInstance(),
      };

      const env = createEnvelope<EventEnvelope>({ event_id: event.event_id, sent_at: '123' }, [
        [{ type: 'event' }, event] as EventItem,
      ]);

      await NATIVE.sendEnvelope(env);

      expect(RNSentry.captureEnvelope).toHaveBeenCalledWith(
        base64StringFromByteArray(
          utf8ToBytes(
            '{"event_id":"event0","sent_at":"123"}\n' +
              '{"type":"event","content_type":"application/json","length":93}\n' +
              '{"event_id":"event0","sdk":{"name":"test-sdk-name","version":"2.1.3"},"instance":{"value":0}}\n',
          ),
        ),
        { hardCrashed: false },
      );
    });
    test('does not call RNSentry at all if enableNative is false', async () => {
      try {
        await NATIVE.initNativeSdk({
          dsn: VALID_DSN,
          enableNative: false,
          devServerUrl: undefined,
          defaultSidecarUrl: undefined,
          mobileReplayOptions: undefined,
        });

        // @ts-expect-error for testing, does not accept an empty class.
        await NATIVE.sendEnvelope({});
      } catch (error) {
        // @ts-expect-error it is an error but it does not know the type.
        expect(error.message).toMatch('Native is disabled');
      }
      expect(RNSentry.captureEnvelope).not.toHaveBeenCalled();
    });
    test('Encloses message to an object and not introduce empty breadcrumbs on Android', async () => {
      NATIVE.platform = 'android';

      const event: Event = {
        event_id: 'event0',
        message: 'test',
      };

      const env = createEnvelope<EventEnvelope>({ event_id: event.event_id as string, sent_at: '123' }, [
        [{ type: 'event' }, event] as EventItem,
      ]);

      await NATIVE.sendEnvelope(env);

      expect(RNSentry.captureEnvelope).toHaveBeenCalledWith(
        base64StringFromByteArray(
          utf8ToBytes(
            '{"event_id":"event0","sent_at":"123"}\n' +
              '{"type":"event","content_type":"application/json","length":50}\n' +
              '{"event_id":"event0","message":{"message":"test"}}\n',
          ),
        ),
        { hardCrashed: false },
      );
    });
    test('Keeps breadcrumbs on Android if mechanism.handled is true', async () => {
      NATIVE.platform = 'android';

      const event: Event = {
        event_id: 'event0',
        exception: {
          values: [
            {
              mechanism: {
                handled: true,
                type: '',
              },
            },
          ],
        },
        breadcrumbs: [
          {
            message: 'crumb!',
          },
        ],
      };

      const env = createEnvelope<EventEnvelope>({ event_id: event.event_id as string, sent_at: '123' }, [
        [{ type: 'event' }, event] as EventItem,
      ]);

      await NATIVE.sendEnvelope(env);

      expect(RNSentry.captureEnvelope).toHaveBeenCalledWith(
        base64StringFromByteArray(
          utf8ToBytes(
            '{"event_id":"event0","sent_at":"123"}\n' +
              '{"type":"event","content_type":"application/json","length":124}\n' +
              '{"event_id":"event0","exception":{"values":[{"mechanism":{"handled":true,"type":""}}]},"breadcrumbs":[{"message":"crumb!"}]}\n',
          ),
        ),
        { hardCrashed: false },
      );
    });
    test('Keeps breadcrumbs on Android if there is no exception', async () => {
      NATIVE.platform = 'android';

      const event: Event = {
        event_id: 'event0',
        breadcrumbs: [
          {
            message: 'crumb!',
          },
        ],
      };

      const env = createEnvelope<EventEnvelope>({ event_id: event.event_id as string, sent_at: '123' }, [
        [{ type: 'event' }, event] as EventItem,
      ]);

      await NATIVE.sendEnvelope(env);

      expect(RNSentry.captureEnvelope).toHaveBeenCalledWith(
        base64StringFromByteArray(
          utf8ToBytes(
            '{"event_id":"event0","sent_at":"123"}\n' +
              '{"type":"event","content_type":"application/json","length":58}\n' +
              '{"event_id":"event0","breadcrumbs":[{"message":"crumb!"}]}\n',
          ),
        ),
        { hardCrashed: false },
      );
    });
    test('Keeps breadcrumbs on Android if mechanism.handled is false', async () => {
      NATIVE.platform = 'android';

      const event: Event = {
        event_id: 'event0',
        exception: {
          values: [
            {
              mechanism: {
                handled: false,
                type: 'onerror',
              },
            },
          ],
        },
        breadcrumbs: [
          {
            message: 'crumb!',
          },
        ],
      };

      const env = createEnvelope<EventEnvelope>({ event_id: event.event_id as string, sent_at: '123' }, [
        [{ type: 'event' }, event] as EventItem,
      ]);

      await NATIVE.sendEnvelope(env);

      expect(RNSentry.captureEnvelope).toHaveBeenCalledWith(
        base64StringFromByteArray(
          utf8ToBytes(
            '{"event_id":"event0","sent_at":"123"}\n' +
              '{"type":"event","content_type":"application/json","length":132}\n' +
              '{"event_id":"event0","exception":{"values":[{"mechanism":{"handled":false,"type":"onerror"}}]},"breadcrumbs":[{"message":"crumb!"}]}\n',
          ),
        ),
        { hardCrashed: true },
      );
    });

    test('preserves content_type for logs (application/vnd.sentry.items.log+json)', async () => {
      const logPayload = {
        timestamp: 1234567890,
        level: 'info' as LogSeverityLevel,
        body: 'test log message',
        logger: 'test-logger',
      };

      const env = createEnvelope<LogEnvelope>({ event_id: 'log0', sent_at: '123' }, [
        [
          {
            type: 'log',
            content_type: 'application/vnd.sentry.items.log+json',
            item_count: 1,
          },
          { items: [logPayload] },
        ],
      ]);

      await NATIVE.sendEnvelope(env);

      const expectedPayload = JSON.stringify({ items: [logPayload] });
      const expectedLength = utf8ToBytes(expectedPayload).length;

      expect(RNSentry.captureEnvelope).toHaveBeenCalledWith(
        base64StringFromByteArray(
          utf8ToBytes(
            '{"event_id":"log0","sent_at":"123"}\n' +
              `{"type":"log","content_type":"application/vnd.sentry.items.log+json","item_count":1,"length":${expectedLength}}\n` +
              `${expectedPayload}\n`,
          ),
        ),
        { hardCrashed: false },
      );
    });

    test('preserves content_type for metrics (application/vnd.sentry.items.trace-metric+json)', async () => {
      const metricsPayload = {
        timestamp: 1234567890,
        trace_id: 'trace_id',
        name: 'metric.name',
        type: 'counter' as MetricType,
        value: 42,
        measurements: {
          'metric.name': { value: 42 },
        },
      };

      const env = createEnvelope<MetricEnvelope>({ event_id: 'metric0', sent_at: '123' }, [
        [
          {
            type: 'trace_metric',
            content_type: 'application/vnd.sentry.items.trace-metric+json',
            item_count: 1,
          },
          { items: [metricsPayload] },
        ],
      ]);

      await NATIVE.sendEnvelope(env);

      const expectedPayload = JSON.stringify({ items: [metricsPayload] });
      const expectedLength = utf8ToBytes(expectedPayload).length;

      expect(RNSentry.captureEnvelope).toHaveBeenCalledWith(
        base64StringFromByteArray(
          utf8ToBytes(
            '{"event_id":"metric0","sent_at":"123"}\n' +
              `{"type":"trace_metric","content_type":"application/vnd.sentry.items.trace-metric+json","item_count":1,"length":${expectedLength}}\n` +
              `${expectedPayload}\n`,
          ),
        ),
        { hardCrashed: false },
      );
    });

    test('preserves custom content_type when provided', async () => {
      const payload = {
        event_id: 'event0',
        message: 'test',
      };
      const env = createEnvelope({ event_id: 'foo1', sent_at: '123' }, [
        [
          {
            type: 'event',
            content_type: 'application/custom-type',
          },
          payload,
        ],
      ]);

      await NATIVE.sendEnvelope(env);

      const expectedPayload = JSON.stringify(payload);
      const expectedLength = utf8ToBytes(expectedPayload).length;
      expect(RNSentry.captureEnvelope).toHaveBeenCalledWith(
        base64StringFromByteArray(
          utf8ToBytes(
            '{"event_id":"foo1","sent_at":"123"}\n' +
              `{"type":"event","content_type":"application/custom-type","length":${expectedLength}}\n` +
              `${expectedPayload}\n`,
          ),
        ),
        { hardCrashed: false },
      );
    });
  });

  describe('fetchRelease', () => {
    test('fetches the release from native', async () => {
      await expect(NATIVE.fetchNativeRelease()).resolves.toMatchObject({
        build: '1.0.0.1',
        id: 'test-mock',
        version: '1.0.0',
      });
    });
  });

  describe('deviceContexts', () => {
    test('returns context object from native module on ios', async () => {
      NATIVE.platform = 'ios';

      await expect(NATIVE.fetchNativeDeviceContexts()).resolves.toMatchObject({
        someContext: {
          someValue: 0,
        },
      });

      expect(RNSentry.fetchNativeDeviceContexts).toHaveBeenCalled();
    });
    test('returns context object from native module on android', async () => {
      NATIVE.platform = 'android';

      await expect(NATIVE.fetchNativeDeviceContexts()).resolves.toMatchObject({
        someContext: {
          someValue: 0,
        },
      });

      expect(RNSentry.fetchNativeDeviceContexts).toHaveBeenCalled();
    });
  });

  describe('isModuleLoaded', () => {
    test('returns true when module is loaded', () => {
      expect(NATIVE._isModuleLoaded(RNSentry)).toBe(true);
    });
  });

  describe('crash', () => {
    test('calls the native crash', () => {
      NATIVE.nativeCrash();

      expect(RNSentry.crash).toHaveBeenCalled();
    });
    test('does not call crash if enableNative is false', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: false,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });
      NATIVE.nativeCrash();

      expect(RNSentry.crash).not.toHaveBeenCalled();
    });
  });

  describe('setUser', () => {
    test('serializes all user object keys', async () => {
      NATIVE.setUser({
        email: 'hello@sentry.io',
        id: 3.14159265359,
        unique: 123,
      });

      expect(RNSentry.setUser).toHaveBeenCalledWith(
        {
          email: 'hello@sentry.io',
          id: '3.14159265359',
        },
        {
          unique: '123',
        },
      );
    });

    test('Calls native setUser with empty object as second param if no unique keys', async () => {
      NATIVE.setUser({
        id: 'Hello',
      });

      expect(RNSentry.setUser).toHaveBeenCalledWith(
        {
          id: 'Hello',
        },
        {},
      );
    });

    test('serializes user with geo data', async () => {
      NATIVE.setUser({
        id: '123',
        email: 'test@example.com',
        username: 'testuser',
        geo: {
          city: 'San Francisco',
          country_code: 'US',
          region: 'California',
        },
        customField: 'customValue',
      });

      expect(RNSentry.setUser).toHaveBeenCalledWith(
        {
          id: '123',
          email: 'test@example.com',
          username: 'testuser',
          geo: {
            city: 'San Francisco',
            country_code: 'US',
            region: 'California',
          },
        },
        {
          customField: 'customValue',
        },
      );
    });

    test('serializes user with partial geo data', async () => {
      NATIVE.setUser({
        id: '123',
        geo: {
          city: 'New York',
          country_code: 'US',
        },
      });

      expect(RNSentry.setUser).toHaveBeenCalledWith(
        {
          id: '123',
          geo: {
            city: 'New York',
            country_code: 'US',
          },
        },
        {},
      );
    });

    test('serializes user with empty geo data', async () => {
      NATIVE.setUser({
        id: '123',
        geo: {},
      });

      expect(RNSentry.setUser).toHaveBeenCalledWith(
        {
          id: '123',
          geo: {},
        },
        {},
      );
    });

    test('serializes user with undefined geo', async () => {
      NATIVE.setUser({
        id: '123',
        geo: undefined,
      });

      expect(RNSentry.setUser).toHaveBeenCalledWith(
        {
          id: '123',
          geo: undefined,
        },
        {},
      );
    });
  });

  describe('_processLevel', () => {
    test('converts deprecated levels', () => {
      expect(NATIVE._processLevel('log' as SeverityLevel)).toBe('debug' as SeverityLevel);
    });
    test('returns non-deprecated levels', () => {
      expect(NATIVE._processLevel('debug' as SeverityLevel)).toBe('debug' as SeverityLevel);
      expect(NATIVE._processLevel('fatal' as SeverityLevel)).toBe('fatal' as SeverityLevel);
      expect(NATIVE._processLevel('info' as SeverityLevel)).toBe('info' as SeverityLevel);
      expect(NATIVE._processLevel('warning' as SeverityLevel)).toBe('warning' as SeverityLevel);
      expect(NATIVE._processLevel('error' as SeverityLevel)).toBe('error' as SeverityLevel);
    });
  });

  describe('closeNativeSdk', () => {
    NATIVE.enableNative = true;
    test('closeNativeSdk calls native bridge', async () => {
      await NATIVE.closeNativeSdk();

      expect(RNSentry.closeNativeSdk).toHaveBeenCalled();
      expect(NATIVE.enableNative).toBe(false);
    });
  });

  describe('profiling', () => {
    test('start profiling returns true', () => {
      (RNSentry.startProfiling as jest.MockedFunction<typeof RNSentry.startProfiling>).mockReturnValue({
        started: true,
      });
      expect(NATIVE.startProfiling(true)).toBe(true);
    });
    test('failed start profiling returns false', () => {
      (RNSentry.startProfiling as jest.MockedFunction<typeof RNSentry.startProfiling>).mockReturnValue({
        error: 'error',
      });
      expect(NATIVE.startProfiling(true)).toBe(false);
    });
    test('stop profiling returns hermes profile', () => {
      (RNSentry.stopProfiling as jest.MockedFunction<typeof RNSentry.stopProfiling>).mockReturnValue({
        profile: '{ "valid": "hermes" }',
      });
      expect(NATIVE.stopProfiling()).toEqual({
        hermesProfile: { valid: 'hermes' },
      });
    });
    test('stop profiling returns hermes and native profiles', () => {
      (RNSentry.stopProfiling as jest.MockedFunction<typeof RNSentry.stopProfiling>).mockReturnValue({
        profile: '{ "valid": "hermes" }',
        nativeProfile: { valid: 'native' },
      });
      expect(NATIVE.stopProfiling()).toEqual({
        hermesProfile: { valid: 'hermes' },
        nativeProfile: { valid: 'native' },
      });
    });
    test('stop profiling returns hermes and android profiles', () => {
      (RNSentry.stopProfiling as jest.MockedFunction<typeof RNSentry.stopProfiling>).mockReturnValue({
        profile: '{ "valid": "hermes" }',
        androidProfile: { valid: 'android' },
      });
      expect(NATIVE.stopProfiling()).toEqual({
        hermesProfile: { valid: 'hermes' },
        androidProfile: { valid: 'android' },
      });
    });
    test('failed stop profiling returns null', () => {
      (RNSentry.stopProfiling as jest.MockedFunction<typeof RNSentry.stopProfiling>).mockReturnValue({
        error: 'error',
      });
      expect(NATIVE.stopProfiling()).toBe(null);
    });
    test('stop profiling warns about a missing native profile when platform profilers were started', () => {
      const warn = jest.spyOn(debug, 'warn');
      (RNSentry.startProfiling as jest.MockedFunction<typeof RNSentry.startProfiling>).mockReturnValue({
        started: true,
      });
      (RNSentry.stopProfiling as jest.MockedFunction<typeof RNSentry.stopProfiling>).mockReturnValue({
        profile: '{ "valid": "hermes" }',
      });

      NATIVE.startProfiling(true);
      NATIVE.stopProfiling();

      expect(warn).toHaveBeenCalledWith('[NATIVE] Stop Profiling Failed: No Native Profile');
    });
    test('stop profiling does not warn about a missing native profile when only Hermes was started', () => {
      const warn = jest.spyOn(debug, 'warn');
      (RNSentry.startProfiling as jest.MockedFunction<typeof RNSentry.startProfiling>).mockReturnValue({
        started: true,
      });
      (RNSentry.stopProfiling as jest.MockedFunction<typeof RNSentry.stopProfiling>).mockReturnValue({
        profile: '{ "valid": "hermes" }',
      });

      NATIVE.startProfiling(false);
      NATIVE.stopProfiling();

      expect(warn).not.toHaveBeenCalledWith('[NATIVE] Stop Profiling Failed: No Native Profile');
    });
    test('stop profiling returns null on invalid json profile', () => {
      (RNSentry.stopProfiling as jest.MockedFunction<typeof RNSentry.stopProfiling>).mockReturnValue({
        profile: 'invalid',
      });
      expect(NATIVE.stopProfiling()).toBe(null);
    });
  });

  describe('setExtra', () => {
    test('passes string value to native method', () => {
      NATIVE.setExtra('key', 'string value');
      expect(RNSentry.setExtra).toHaveBeenCalledWith('key', 'string value');
      expect(RNSentry.setExtra).toHaveBeenCalledOnce();
    });

    test('stringifies number value before passing to native method', () => {
      NATIVE.setExtra('key', 42);
      expect(RNSentry.setExtra).toHaveBeenCalledWith('key', '42');
      expect(RNSentry.setExtra).toHaveBeenCalledOnce();
    });

    test('stringifies boolean value before passing to native method', () => {
      NATIVE.setExtra('key', true);
      expect(RNSentry.setExtra).toHaveBeenCalledWith('key', 'true');
      expect(RNSentry.setExtra).toHaveBeenCalledOnce();
    });

    test('stringifies object value before passing to native method', () => {
      const obj = { foo: 'bar', baz: 123 };
      NATIVE.setExtra('key', obj);
      expect(RNSentry.setExtra).toHaveBeenCalledWith('key', JSON.stringify(obj));
      expect(RNSentry.setExtra).toHaveBeenCalledOnce();
    });

    test('stringifies array value before passing to native method', () => {
      const arr = [1, 'two', { three: 3 }];
      NATIVE.setExtra('key', arr);
      expect(RNSentry.setExtra).toHaveBeenCalledWith('key', JSON.stringify(arr));
      expect(RNSentry.setExtra).toHaveBeenCalledOnce();
    });

    test('handles null value by stringifying', () => {
      NATIVE.setExtra('key', null);
      expect(RNSentry.setExtra).toHaveBeenCalledWith('key', 'null');
      expect(RNSentry.setExtra).toHaveBeenCalledOnce();
    });

    test('handles undefined value by stringifying', () => {
      NATIVE.setExtra('key', undefined);
      expect(RNSentry.setExtra).toHaveBeenCalledWith('key', 'undefined');
      expect(RNSentry.setExtra).toHaveBeenCalledOnce();
    });

    test('handles non-serializable value by stringifying', () => {
      const circular: { self?: unknown } = {};
      circular.self = circular;
      NATIVE.setExtra('key', circular);
      expect(RNSentry.setExtra).toHaveBeenCalledWith('key', '{"self":"[Circular ~]"}');
      expect(RNSentry.setExtra).toHaveBeenCalledOnce();
    });
  });

  describe('setTag', () => {
    test('passes string value to native method', () => {
      NATIVE.setTag('key', 'string value');
      expect(RNSentry.setTag).toHaveBeenCalledWith('key', 'string value');
      expect(RNSentry.setTag).toHaveBeenCalledOnce();
    });

    test('coerces an undefined value to a string so null never crosses the native bridge', () => {
      // `scope.setTag(key, undefined)` reaches here via `primitiveProcessor`. Without coercion
      // `JSON.stringify(undefined)` is `undefined`, which triggers an RCTConvert warning against
      // the non-nullable native `value` parameter on the New Architecture. See #6645.
      NATIVE.setTag('key', undefined);
      expect(RNSentry.setTag).toHaveBeenCalledWith('key', 'undefined');
      expect(RNSentry.setTag).toHaveBeenCalledOnce();
    });

    test('stringifies a non-string value before passing to native method', () => {
      // `primitiveProcessor` forwards non-string primitives unchanged, so a number can reach here.
      NATIVE.setTag('key', 42 as unknown as string);
      expect(RNSentry.setTag).toHaveBeenCalledWith('key', '42');
      expect(RNSentry.setTag).toHaveBeenCalledOnce();
    });

    test('does not call native method when enableNative is false', () => {
      NATIVE.enableNative = false;
      NATIVE.setTag('key', 'value');
      expect(RNSentry.setTag).not.toHaveBeenCalled();
    });
  });

  describe('addFeatureFlag', () => {
    test('passes name and boolean value to native method', () => {
      NATIVE.addFeatureFlag('my-flag', true);
      expect(RNSentry.addFeatureFlag).toHaveBeenCalledWith('my-flag', true);
      expect(RNSentry.addFeatureFlag).toHaveBeenCalledOnce();
    });

    test('passes false value to native method', () => {
      NATIVE.addFeatureFlag('my-flag', false);
      expect(RNSentry.addFeatureFlag).toHaveBeenCalledWith('my-flag', false);
      expect(RNSentry.addFeatureFlag).toHaveBeenCalledOnce();
    });

    test('does not call native method when enableNative is false', () => {
      NATIVE.enableNative = false;
      NATIVE.addFeatureFlag('my-flag', true);
      expect(RNSentry.addFeatureFlag).not.toHaveBeenCalled();
    });
  });

  describe('clearFeatureFlags', () => {
    test('calls native method', () => {
      NATIVE.clearFeatureFlags();
      expect(RNSentry.clearFeatureFlags).toHaveBeenCalledOnce();
    });

    test('does not call native method when enableNative is false', () => {
      NATIVE.enableNative = false;
      NATIVE.clearFeatureFlags();
      expect(RNSentry.clearFeatureFlags).not.toHaveBeenCalled();
    });

    test('does not throw when the native module predates the method', () => {
      const clearFeatureFlags = RNSentry.clearFeatureFlags;
      // @ts-expect-error simulating an older native binary
      delete RNSentry.clearFeatureFlags;
      try {
        expect(() => NATIVE.clearFeatureFlags()).not.toThrow();
      } finally {
        RNSentry.clearFeatureFlags = clearFeatureFlags;
      }
    });
  });

  describe('setContext', () => {
    test('passes plain JS object to native method', () => {
      const context = { foo: 'bar', baz: 123 };
      NATIVE.setContext('key', context);
      expect(RNSentry.setContext).toHaveBeenCalledWith('key', context);
      expect(RNSentry.setContext).toHaveBeenCalledOnce();
    });

    test('converts non-plain JS object to plain object before passing to native method', () => {
      class TestClass {
        prop = 'value';
      }
      const context = new TestClass();
      NATIVE.setContext('key', context);
      expect(RNSentry.setContext).toHaveBeenCalledWith('key', { prop: 'value' });
      expect(RNSentry.setContext).toHaveBeenCalledOnce();
    });

    test('converts array to object with "value" key before passing to native method', () => {
      const context = [1, 'two', { three: 3 }];
      NATIVE.setContext('key', context);
      expect(RNSentry.setContext).toHaveBeenCalledWith('key', { value: [1, 'two', { three: 3 }] });
      expect(RNSentry.setContext).toHaveBeenCalledOnce();
    });

    test('converts string primitive to object with "value" key before passing to native method', () => {
      NATIVE.setContext('key', 'string value' as unknown as object);
      expect(RNSentry.setContext).toHaveBeenCalledWith('key', { value: 'string value' });
      expect(RNSentry.setContext).toHaveBeenCalledOnce();
    });

    test('converts number primitive to object with "value" key before passing to native method', () => {
      NATIVE.setContext('key', 42 as unknown as object);
      expect(RNSentry.setContext).toHaveBeenCalledWith('key', { value: 42 });
      expect(RNSentry.setContext).toHaveBeenCalledOnce();
    });

    test('converts boolean primitive to object with "value" key before passing to native method', () => {
      NATIVE.setContext('key', true as unknown as object);
      expect(RNSentry.setContext).toHaveBeenCalledWith('key', { value: true });
      expect(RNSentry.setContext).toHaveBeenCalledOnce();
    });

    test('handles null value by calling the native removeContext method', () => {
      NATIVE.setContext('key', null);
      // `null` must not reach `setContext`: on the New Architecture that would cross the bridge as
      // `NSNull` and trigger an RCTConvert warning. See #6645.
      expect(RNSentry.removeContext).toHaveBeenCalledWith('key');
      expect(RNSentry.removeContext).toHaveBeenCalledOnce();
      expect(RNSentry.setContext).not.toHaveBeenCalled();
    });

    test('falls back to setContext(key, null) when native removeContext is unavailable', () => {
      const original = RNSentry.removeContext;
      // Simulate a stale native binary that predates the `removeContext` method.
      (RNSentry as unknown as { removeContext: unknown }).removeContext = undefined;
      try {
        NATIVE.setContext('key', null);
        expect(RNSentry.setContext).toHaveBeenCalledWith('key', null);
        expect(RNSentry.setContext).toHaveBeenCalledOnce();
      } finally {
        (RNSentry as unknown as { removeContext: unknown }).removeContext = original;
      }
    });

    test('handles undefined value by converting to object with "value" key', () => {
      NATIVE.setContext('key', undefined as unknown as object);
      expect(RNSentry.setContext).toHaveBeenCalledWith('key', { value: undefined });
      expect(RNSentry.setContext).toHaveBeenCalledOnce();
    });

    test('handles non-serializable value by converting to normalized object', () => {
      const circular: { self?: unknown } = {};
      circular.self = circular;
      NATIVE.setContext('key', circular);
      expect(RNSentry.setContext).toHaveBeenCalledWith('key', { self: '[Circular ~]' });
      expect(RNSentry.setContext).toHaveBeenCalledOnce();
    });
  });

  describe('crashedLastRun', () => {
    test('return true when promise resolves true ', async () => {
      (RNSentry.crashedLastRun as jest.Mock).mockResolvedValue(true);

      const result = await NATIVE.crashedLastRun();
      expect(result).toBeTrue();
    });

    test('return true when promise resolves false ', async () => {
      (RNSentry.crashedLastRun as jest.Mock).mockResolvedValue(false);

      const result = await NATIVE.crashedLastRun();
      expect(result).toBeFalse();
    });

    test('return null when promise does not resolve ', async () => {
      (RNSentry.crashedLastRun as jest.Mock).mockResolvedValue(undefined);

      const result = await NATIVE.crashedLastRun();
      expect(result).toBeNull();
    });
  });

  describe('pauseAppHangTracking', () => {
    test('calls native pauseAppHangTracking', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });
      NATIVE.pauseAppHangTracking();
      expect(RNSentry.pauseAppHangTracking).toHaveBeenCalled();
    });

    test('does not call native when enableNative is false', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: false,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });
      NATIVE.pauseAppHangTracking();
      expect(RNSentry.pauseAppHangTracking).not.toHaveBeenCalled();
    });
  });

  describe('resumeAppHangTracking', () => {
    test('calls native resumeAppHangTracking', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });
      NATIVE.resumeAppHangTracking();
      expect(RNSentry.resumeAppHangTracking).toHaveBeenCalled();
    });

    test('does not call native when enableNative is false', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: false,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });
      NATIVE.resumeAppHangTracking();
      expect(RNSentry.resumeAppHangTracking).not.toHaveBeenCalled();
    });
  });

  describe('JS hang tracking', () => {
    const initNative = (enableNative: boolean) =>
      NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

    test('startJsHangTracking passes the timeout and the bundle Debug ID to native', async () => {
      await initNative(true);

      NATIVE.startJsHangTracking(2000, 'debug-id');

      expect(RNSentry.startJsHangTracking).toHaveBeenCalledWith(2000, 'debug-id');
    });

    test('stopJsHangTracking calls native', async () => {
      await initNative(true);

      NATIVE.stopJsHangTracking();

      expect(RNSentry.stopJsHangTracking).toHaveBeenCalled();
    });

    test('setAttachJsHangFlamegraph passes the value to native', async () => {
      await initNative(true);

      NATIVE.setAttachJsHangFlamegraph(true);

      expect(RNSentry.setAttachJsHangFlamegraph).toHaveBeenCalledWith(true);
    });

    test('setAttachJsHangFlamegraph does not throw when native throws', async () => {
      await initNative(true);
      (RNSentry.setAttachJsHangFlamegraph as jest.Mock).mockImplementationOnce(() => {
        throw new Error('native error');
      });

      const error = jest.spyOn(debug, 'error');

      expect(() => NATIVE.setAttachJsHangFlamegraph(true)).not.toThrow();
      expect(error).toHaveBeenCalledWith('[NATIVE] Set Attach JS Hang Flamegraph Failed', expect.any(Error));
      error.mockRestore();
    });

    test('does not call native when enableNative is false', async () => {
      await initNative(false);

      NATIVE.startJsHangTracking(2000, null);
      NATIVE.stopJsHangTracking();
      NATIVE.setAttachJsHangFlamegraph(true);

      expect(RNSentry.startJsHangTracking).not.toHaveBeenCalled();
      expect(RNSentry.stopJsHangTracking).not.toHaveBeenCalled();
      expect(RNSentry.setAttachJsHangFlamegraph).not.toHaveBeenCalled();
    });

    test('does not throw when an older native binary does not have the methods', async () => {
      await initNative(true);
      const { startJsHangTracking, stopJsHangTracking, setAttachJsHangFlamegraph } = RNSentry;
      // @ts-expect-error simulates an older native binary
      RNSentry.startJsHangTracking = undefined;
      // @ts-expect-error simulates an older native binary
      RNSentry.stopJsHangTracking = undefined;
      // @ts-expect-error simulates an older native binary
      RNSentry.setAttachJsHangFlamegraph = undefined;

      expect(() => NATIVE.startJsHangTracking(2000, null)).not.toThrow();
      expect(() => NATIVE.stopJsHangTracking()).not.toThrow();
      expect(() => NATIVE.setAttachJsHangFlamegraph(true)).not.toThrow();

      RNSentry.startJsHangTracking = startJsHangTracking;
      RNSentry.stopJsHangTracking = stopJsHangTracking;
      RNSentry.setAttachJsHangFlamegraph = setAttachJsHangFlamegraph;
    });

    test('starts JS hang tracking when only setAttachJsHangFlamegraph is missing', async () => {
      await initNative(true);
      const { setAttachJsHangFlamegraph } = RNSentry;
      // @ts-expect-error simulates a native binary from before the flame graph option
      RNSentry.setAttachJsHangFlamegraph = undefined;

      expect(() => NATIVE.setAttachJsHangFlamegraph(true)).not.toThrow();
      NATIVE.startJsHangTracking(2000, 'debug-id');

      expect(RNSentry.startJsHangTracking).toHaveBeenCalledWith(2000, 'debug-id');
      RNSentry.setAttachJsHangFlamegraph = setAttachJsHangFlamegraph;
    });
  });

  describe('replay controls', () => {
    const controls: {
      name:
        | 'start'
        | 'startBuffering'
        | 'stop'
        | 'pause'
        | 'resume'
        | 'pauseTouchTracking'
        | 'resumeTouchTracking'
        | 'flush';
      call: () => Promise<void>;
      native: jest.Mock;
    }[] = [
      { name: 'start', call: () => NATIVE.startReplay(), native: RNSentry.startReplay as jest.Mock },
      {
        name: 'startBuffering',
        call: () => NATIVE.startReplayBuffering(),
        native: RNSentry.startReplayBuffering as jest.Mock,
      },
      { name: 'stop', call: () => NATIVE.stopReplay(), native: RNSentry.stopReplay as jest.Mock },
      { name: 'pause', call: () => NATIVE.pauseReplay(), native: RNSentry.pauseReplay as jest.Mock },
      { name: 'resume', call: () => NATIVE.resumeReplay(), native: RNSentry.resumeReplay as jest.Mock },
      {
        name: 'pauseTouchTracking',
        call: () => NATIVE.pauseReplayTouchTracking(),
        native: RNSentry.pauseReplayTouchTracking as jest.Mock,
      },
      {
        name: 'resumeTouchTracking',
        call: () => NATIVE.resumeReplayTouchTracking(),
        native: RNSentry.resumeReplayTouchTracking as jest.Mock,
      },
      { name: 'flush', call: () => NATIVE.flushReplay(), native: RNSentry.flushReplay as jest.Mock },
    ];

    it.each(controls)('$name calls the native replay control when enabled', async ({ call, native }) => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });
      await call();
      expect(native).toHaveBeenCalled();
    });

    it.each(controls)('$name does not call native when enableNative is false', async ({ call, native }) => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: false,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });
      await call();
      expect(native).not.toHaveBeenCalled();
    });

    it.each(controls)(
      '$name resolves without calling native when the method is missing on the binary',
      async ({ name, call, native }) => {
        await NATIVE.initNativeSdk({
          dsn: VALID_DSN,
          enableNative: true,
          devServerUrl: undefined,
          defaultSidecarUrl: undefined,
          mobileReplayOptions: undefined,
        });
        const methodName = (
          {
            start: 'startReplay',
            startBuffering: 'startReplayBuffering',
            stop: 'stopReplay',
            pause: 'pauseReplay',
            resume: 'resumeReplay',
            pauseTouchTracking: 'pauseReplayTouchTracking',
            resumeTouchTracking: 'resumeReplayTouchTracking',
            flush: 'flushReplay',
          } as const
        )[name];
        const original = (RNSentry as unknown as Record<string, unknown>)[methodName];
        (RNSentry as unknown as Record<string, unknown>)[methodName] = undefined;
        try {
          await expect(call()).resolves.toBeUndefined();
          expect(native).not.toHaveBeenCalled();
        } finally {
          (RNSentry as unknown as Record<string, unknown>)[methodName] = original;
        }
      },
    );
  });

  describe('registerReplayTraceId', () => {
    const TRACE_ID = 'd6566d2f24e848fe864f8d4df192d67c';

    it('forwards the trace id to native when enabled', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      NATIVE.registerReplayTraceId(TRACE_ID);

      expect(RNSentry.registerReplayTraceId).toHaveBeenCalledWith(TRACE_ID);
    });

    it('does not call native when enableNative is false', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: false,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });

      NATIVE.registerReplayTraceId(TRACE_ID);

      expect(RNSentry.registerReplayTraceId).not.toHaveBeenCalled();
    });

    it('is a no-op when the method is missing on the binary', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });
      const original = (RNSentry as unknown as Record<string, unknown>).registerReplayTraceId;
      (RNSentry as unknown as Record<string, unknown>).registerReplayTraceId = undefined;

      try {
        expect(() => NATIVE.registerReplayTraceId(TRACE_ID)).not.toThrow();
      } finally {
        (RNSentry as unknown as Record<string, unknown>).registerReplayTraceId = original;
      }
    });

    it('swallows native errors instead of throwing into the caller', async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });
      (RNSentry.registerReplayTraceId as jest.Mock).mockImplementationOnce(() => {
        throw new Error('native boom');
      });

      expect(() => NATIVE.registerReplayTraceId(TRACE_ID)).not.toThrow();
    });
  });

  describe('startProfiler, stopProfiler and getCurrentThreadId', () => {
    beforeEach(async () => {
      await NATIVE.initNativeSdk({
        dsn: VALID_DSN,
        enableNative: true,
        devServerUrl: undefined,
        defaultSidecarUrl: undefined,
        mobileReplayOptions: undefined,
      });
    });

    it('resolves the native profiler id', async () => {
      await expect(NATIVE.startProfiler()).resolves.toBe('profiler-id');
    });

    it('calls the native stopProfiler', async () => {
      await NATIVE.stopProfiler();

      expect(RNSentry.stopProfiler).toHaveBeenCalledTimes(1);
    });

    it('resolves null when the methods are missing on the binary', async () => {
      const module = RNSentry as unknown as Record<string, unknown>;
      const { startProfiler, stopProfiler } = module;
      module.startProfiler = undefined;
      module.stopProfiler = undefined;

      try {
        await expect(NATIVE.startProfiler()).resolves.toBeNull();
        await expect(NATIVE.stopProfiler()).resolves.toBeUndefined();
      } finally {
        module.startProfiler = startProfiler;
        module.stopProfiler = stopProfiler;
      }
    });

    it('returns the native thread id', () => {
      expect(NATIVE.getCurrentThreadId()).toBe('1234');
    });

    it('returns null when getCurrentThreadId is missing on the binary', () => {
      const module = RNSentry as unknown as Record<string, unknown>;
      const { getCurrentThreadId } = module;
      module.getCurrentThreadId = undefined;

      try {
        expect(NATIVE.getCurrentThreadId()).toBeNull();
      } finally {
        module.getCurrentThreadId = getCurrentThreadId;
      }
    });

    it('swallows native rejections', async () => {
      (RNSentry.startProfiler as jest.Mock).mockRejectedValueOnce(new Error('native boom'));
      (RNSentry.stopProfiler as jest.Mock).mockRejectedValueOnce(new Error('native boom'));

      await expect(NATIVE.startProfiler()).resolves.toBeNull();
      await expect(NATIVE.stopProfiler()).resolves.toBeUndefined();
    });
  });

  describe('primitiveProcessor and _setPrimitiveProcessor', () => {
    describe('primitiveProcessor', () => {
      it('default primitiveProcessor returns value as string', () => {
        expect(NATIVE.primitiveProcessor('test')).toBe('test');
        expect(NATIVE.primitiveProcessor(123)).toBe(123);
        expect(NATIVE.primitiveProcessor(true)).toBe(true);
        expect(NATIVE.primitiveProcessor(null)).toBe(null);
        expect(NATIVE.primitiveProcessor(undefined)).toBe(undefined);
      });

      it('handles all primitive types correctly', () => {
        const testCases = [
          { input: 'string', expected: 'string' },
          { input: 42, expected: 42 },
          { input: true, expected: true },
          { input: false, expected: false },
          { input: null, expected: null },
          { input: undefined, expected: undefined },
          { input: BigInt(123), expected: BigInt(123) },
        ];

        testCases.forEach(({ input, expected }) => {
          expect(NATIVE.primitiveProcessor(input)).toBe(expected);
        });
      });
    });

    describe('_setPrimitiveProcessor', () => {
      it('sets primitiveProcessor to the provided function', () => {
        const mockProcessor = jest.fn(value => `processed_${value}`);

        NATIVE._setPrimitiveProcessor(mockProcessor);

        expect(NATIVE.primitiveProcessor).toBe(mockProcessor);
      });

      it('allows custom processing of primitive values', () => {
        const customProcessor = (value: any) => {
          if (typeof value === 'boolean') {
            return value ? 'YES' : 'NO';
          }
          if (value === null) {
            return 'NULL';
          }
          return String(value);
        };

        NATIVE._setPrimitiveProcessor(customProcessor);

        expect(NATIVE.primitiveProcessor(true)).toBe('YES');
        expect(NATIVE.primitiveProcessor(false)).toBe('NO');
        expect(NATIVE.primitiveProcessor(null)).toBe('NULL');
        expect(NATIVE.primitiveProcessor(42)).toBe('42');
        expect(NATIVE.primitiveProcessor('test')).toBe('test');
      });

      it('can be chained with PrimitiveToString for consistent formatting', () => {
        const { PrimitiveToString } = require('../src/js/utils/primitiveConverter');

        NATIVE._setPrimitiveProcessor(PrimitiveToString);

        expect(NATIVE.primitiveProcessor(true)).toBe('True');
        expect(NATIVE.primitiveProcessor(false)).toBe('False');
        expect(NATIVE.primitiveProcessor(null)).toBe('');
        expect(NATIVE.primitiveProcessor(42)).toBe('42');
        expect(NATIVE.primitiveProcessor('test')).toBe('test');
        expect(NATIVE.primitiveProcessor(undefined)).toBeUndefined();
      });

      it('can be reset to default behavior', () => {
        const customProcessor = jest.fn();
        NATIVE._setPrimitiveProcessor(customProcessor);
        expect(NATIVE.primitiveProcessor).toBe(customProcessor);

        const defaultProcessor = (value: any) => value;
        NATIVE._setPrimitiveProcessor(defaultProcessor);
        expect(NATIVE.primitiveProcessor).toBe(defaultProcessor);
      });

      it('works with primitiveTagIntegration', () => {
        const { primitiveTagIntegration } = require('../src/js/integrations/primitiveTagIntegration');

        const client = {
          on: jest.fn(),
        };

        const integration = primitiveTagIntegration();
        integration.setup(client);
        integration.afterAllSetup();

        expect(NATIVE.primitiveProcessor(true)).toBe('True');
        expect(NATIVE.primitiveProcessor(false)).toBe('False');
        expect(NATIVE.primitiveProcessor(null)).toBe('');
      });
    });
  });

  describe('isNativeAvailable', () => {
    test('retries module resolution if initially undefined', () => {
      // Simulate the race condition: RNSentry was undefined at module load time
      // but becomes available when isNativeAvailable() is called during init()
      let mockModule: Spec | undefined = undefined;

      jest.resetModules();
      jest.doMock('react-native', () => ({
        NativeModules: {
          get RNSentry() {
            return mockModule;
          },
        },
        Platform: { OS: 'ios' },
      }));
      // Ensure TurboModules path is not used so NativeModules.RNSentry is checked
      jest.doMock('../src/js/utils/environment', () => ({
        isTurboModuleEnabled: () => false,
      }));

      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { NATIVE: isolatedNATIVE } = require('../src/js/wrapper');

      // Initially unavailable (simulates race condition)
      expect(isolatedNATIVE.isNativeAvailable()).toBe(false);

      // Native module becomes available (TurboModule registered)
      mockModule = RNSentry;

      // isNativeAvailable retries and finds it
      expect(isolatedNATIVE.isNativeAvailable()).toBe(true);
    });
  });
});
