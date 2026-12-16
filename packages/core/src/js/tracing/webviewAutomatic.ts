import { debug, getClient } from '@sentry/core';
import * as React from 'react';

import type { SentryWebViewOptions } from './webview';

import { registerFeatureMarker } from '../utils/featureMarkers';
import { createSentryWebViewInjection, WEBVIEW_INTEGRATION_NAME } from './webview';

const WEBVIEW_LABEL = 'Sentry WebView';

/**
 * Text that every script built by `createSentryWebViewInjection` contains. Its presence in
 * the props means the app already applied `sentryWebViewProps` to this WebView.
 */
const SENTRY_INJECTION_MARKER = 'meta[name="sentry-trace"]';

/** Statics of a `forwardRef` component that belong to React, not to the wrapped component. */
const REACT_STATICS = new Set([
  '$$typeof',
  'render',
  'displayName',
  'defaultProps',
  'propTypes',
  'compare',
  'type',
  'prototype',
  'length',
  'name',
  'arguments',
  'caller',
]);

interface WebViewProps {
  injectedJavaScriptBeforeContentLoaded?: unknown;
  onMessage?: unknown;
  [key: string]: unknown;
}

interface SentryWebViewProps extends WebViewProps {
  sentryForwardedRef?: React.Ref<unknown>;
}

function noop(): void {
  // `react-native-webview` only runs injected JavaScript on Android when `onMessage` is set.
}

function getAutomaticAllowedHosts(): string[] | undefined {
  // A structural type instead of the client options type keeps `options.ts` free of an import cycle.
  const options = getClient()?.getOptions() as { webViewTracing?: Partial<SentryWebViewOptions> } | undefined;
  const allowedHosts = options?.webViewTracing?.allowedHosts;
  return Array.isArray(allowedHosts) && allowedHosts.length > 0 ? allowedHosts : undefined;
}

/**
 * Builds the injection for a WebView that mounts while the `webViewTracing` option is set.
 * Returns an empty string when nothing should be injected: the option isn't set, the app
 * already applied `sentryWebViewProps`, or there is no trace to propagate.
 */
function createAutomaticInjection(props: WebViewProps): string {
  try {
    const appScript = props.injectedJavaScriptBeforeContentLoaded;
    if (typeof appScript === 'string' && appScript.includes(SENTRY_INJECTION_MARKER)) {
      // `sentryWebViewProps` on this WebView wins over the app-wide hosts.
      return '';
    }
    const allowedHosts = getAutomaticAllowedHosts();
    if (!allowedHosts) {
      return '';
    }
    // Registered on use, like `sentryWebViewProps`, so adoption counts apps that turned it on.
    registerFeatureMarker(WEBVIEW_INTEGRATION_NAME);
    return createSentryWebViewInjection({ allowedHosts });
  } catch (error) {
    // Never break rendering: the WebView then renders without the trace.
    debug.warn(`[${WEBVIEW_LABEL}] Failed to build the automatic WebView trace injection.`, error);
    return '';
  }
}

/**
 * Wraps the `WebView` of `react-native-webview` so it connects pages on the hosts of the
 * `webViewTracing` option with the app's trace. Sentry's Metro config applies it by
 * redirecting `react-native-webview` imports to a module that exports the wrapped `WebView`.
 *
 * The injection is built once per mount, from the trace active at that moment, so the
 * injected script doesn't change across re-renders. It runs before the app's own
 * `injectedJavaScriptBeforeContentLoaded`, and the app's `onMessage` is kept.
 *
 * Without the option, the wrapped `WebView` renders the original one with unchanged props.
 *
 * @internal
 */
export function wrapWebViewForAutomaticTracing<T extends object>(WebView: T): T {
  if (!WebView) {
    return WebView;
  }
  const OriginalWebView = WebView as unknown as React.ComponentType<WebViewProps>;

  class SentryWebView extends React.Component<SentryWebViewProps> {
    private readonly _sentryInjection: string;

    public constructor(props: SentryWebViewProps) {
      super(props);
      this._sentryInjection = createAutomaticInjection(props);
    }

    public render(): React.ReactNode {
      const { sentryForwardedRef, ...props } = this.props;
      if (!this._sentryInjection) {
        return React.createElement(OriginalWebView, { ...props, ref: sentryForwardedRef });
      }
      const appScript = props.injectedJavaScriptBeforeContentLoaded;
      return React.createElement(OriginalWebView, {
        ...props,
        injectedJavaScriptBeforeContentLoaded:
          typeof appScript === 'string' && appScript.length > 0
            ? `${this._sentryInjection}\n${appScript}`
            : this._sentryInjection,
        onMessage: props.onMessage ?? noop,
        ref: sentryForwardedRef,
      });
    }
  }

  const WrappedWebView = React.forwardRef<unknown, WebViewProps>((props, ref) =>
    React.createElement(SentryWebView, { ...props, sentryForwardedRef: ref }),
  );

  // Keep the statics of `react-native-webview`'s `WebView`, such as `isFileUploadSupported`.
  for (const key of Object.getOwnPropertyNames(WebView)) {
    if (!REACT_STATICS.has(key) && !Object.prototype.hasOwnProperty.call(WrappedWebView, key)) {
      const descriptor = Object.getOwnPropertyDescriptor(WebView, key);
      if (descriptor) {
        Object.defineProperty(WrappedWebView, key, descriptor);
      }
    }
  }
  const original = WebView as { displayName?: string; name?: string };
  WrappedWebView.displayName = original.displayName || original.name || 'WebView';

  return WrappedWebView as unknown as T;
}
