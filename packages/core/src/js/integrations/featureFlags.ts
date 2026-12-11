import {
  featureFlagsIntegration as jsFeatureFlagsIntegration,
  type FeatureFlagsIntegration as JsFeatureFlagsIntegration,
} from '@sentry/browser';
import { debug, getCurrentScope } from '@sentry/core';

import { NATIVE } from '../wrapper';

// The scope context key `@sentry/core` buffers feature flags under. Not exported by `@sentry/core`.
const FLAGS_CONTEXT_KEY = 'flags';

/**
 * The React Native feature flags integration.
 */
export interface FeatureFlagsIntegration extends JsFeatureFlagsIntegration {
  /**
   * Removes all feature flag evaluations from the current scope, on the
   * JavaScript layer and in the native SDKs. Use it when the set of flags
   * changes, for example after a user switches accounts.
   */
  clearFeatureFlags(): void;
}

/**
 * Sentry integration for buffering feature flag evaluations and capturing them
 * on error events and spans.
 *
 * On top of the JavaScript `featureFlagsIntegration` — which attaches flags to
 * events and spans captured on the JavaScript layer — this React Native variant
 * forwards every boolean flag evaluation to the native SDKs. This way flags are
 * also attached to native crashes and native error events.
 *
 * See the [feature flag documentation](https://develop.sentry.dev/sdk/expected-features/#feature-flags) for more information.
 *
 * @example
 * ```
 * import * as Sentry from '@sentry/react-native';
 * import { type FeatureFlagsIntegration } from '@sentry/react-native';
 *
 * // Setup
 * Sentry.init({ integrations: [Sentry.featureFlagsIntegration()] });
 *
 * // Verify
 * const flagsIntegration = Sentry.getClient()?.getIntegrationByName<FeatureFlagsIntegration>('FeatureFlags');
 * if (flagsIntegration) {
 *   flagsIntegration.addFeatureFlag('my-flag', true);
 *   // Later, e.g. after an account switch:
 *   flagsIntegration.clearFeatureFlags();
 * } else {
 *   // check your setup
 * }
 * Sentry.captureException(new Error('broke')); // 'my-flag' should be captured to this Sentry event.
 * ```
 */
export const featureFlagsIntegration = (): FeatureFlagsIntegration => {
  const integration = jsFeatureFlagsIntegration();
  const addFeatureFlagToJs = integration.addFeatureFlag.bind(integration);

  return {
    ...integration,
    addFeatureFlag(name: string, value: unknown): void {
      addFeatureFlagToJs(name, value);
      // The native feature flag APIs only accept boolean values, matching the
      // JavaScript flag buffer which ignores non-boolean evaluations.
      if (typeof value === 'boolean') {
        try {
          NATIVE.addFeatureFlag(name, value);
        } catch (error) {
          // Never let native forwarding break the host app's flag evaluation;
          // the flag is already buffered on the JavaScript scope above.
          debug.error('[FeatureFlags] Failed to forward feature flag to the native SDK:', error);
        }
      }
    },
    clearFeatureFlags(): void {
      getCurrentScope().setContext(FLAGS_CONTEXT_KEY, null);
      try {
        NATIVE.clearFeatureFlags();
      } catch (error) {
        debug.error('[FeatureFlags] Failed to clear feature flags in the native SDK:', error);
      }
    },
  };
};
