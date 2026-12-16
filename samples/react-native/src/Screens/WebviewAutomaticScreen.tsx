import { getTraceData } from '@sentry/core';
import * as React from 'react';
import { Platform, StyleSheet, Text, View } from 'react-native';
import { WebView } from 'react-native-webview';

import { getCurrentDsn, SENTRY_INTERNAL_DSN } from '../dsn';
import { buildDemoPage } from './WebviewScreen';

/**
 * Hosts in the `webViewTracing.allowedHosts` option (App.tsx and sentry.options.json).
 *
 * - iOS loads an inline page under this host's `baseUrl`, so the check works offline.
 *   Cocoa's automatic propagation also covers inline HTML loads.
 * - Android loads a real https page: the Sentry Android Gradle Plugin only rewrites
 *   `WebView.loadUrl`, and `react-native-webview` loads inline HTML with
 *   `loadDataWithBaseURL`, which never receives the automatic script.
 *
 * Neither host is passed to `sentryWebViewProps`: this screen relies on the
 * `webViewTracing` option alone.
 */
export const AUTOMATIC_WEBVIEW_IOS_HOST = 'sentry-webview-auto.local';
export const AUTOMATIC_WEBVIEW_ANDROID_HOST = 'example.com';

// Runs in the loaded page and posts the injected tags back to React Native. Unlike the
// inline demo page's own readback, it also works on pages we don't control. Polls
// because the native script can land after this script runs.
const READ_BACK_INJECTED_TRACE = `(function () {
  var tries = 0;
  function report() {
    var trace = document.querySelector('meta[name="sentry-trace"]');
    var baggage = document.querySelector('meta[name="baggage"]');
    if (!trace) return false;
    window.ReactNativeWebView.postMessage(
      JSON.stringify({ sentryTrace: trace.content, baggage: baggage && baggage.content }),
    );
    return true;
  }
  if (!report()) {
    var iv = setInterval(function () {
      tries++;
      if (report()) {
        clearInterval(iv);
      } else if (tries >= 200) {
        clearInterval(iv);
        window.ReactNativeWebView.postMessage(JSON.stringify({ sentryTrace: null }));
      }
    }, 100);
  }
})();
true;`;

function traceIdOf(sentryTrace: string | null | undefined): string | undefined {
  return sentryTrace?.split('-')[0];
}

/**
 * The WebView gets the trace from the native SDK, which holds the trace of the React
 * Native navigation span (synced from JS) but not the JS span ids. So only the trace id
 * is compared: the span id the page receives differs from the one in React Native.
 */
const WebviewAutomaticScreen = () => {
  const [rnTrace] = React.useState(() => getTraceData()['sentry-trace']);
  const [received, setReceived] = React.useState<string | null>(null);
  const [baggage, setBaggage] = React.useState<string | null>(null);

  const rnTraceId = traceIdOf(rnTrace);
  const connected = rnTraceId !== undefined && traceIdOf(received) === rnTraceId;

  const source = React.useMemo(
    () =>
      Platform.OS === 'android'
        ? { uri: `https://${AUTOMATIC_WEBVIEW_ANDROID_HOST}/` }
        : {
            html: buildDemoPage(getCurrentDsn() ?? SENTRY_INTERNAL_DSN),
            baseUrl: `https://${AUTOMATIC_WEBVIEW_IOS_HOST}/`,
          },
    [],
  );

  return (
    <View style={styles.container}>
      <View style={styles.panel}>
        <Text style={styles.label}>React Native trace</Text>
        <Text style={styles.value} selectable>
          {rnTrace ?? '(no active trace)'}
        </Text>
        <Text style={styles.label}>WebView received (from the native SDK)</Text>
        <Text testID="webview-automatic-received" style={styles.value} selectable>
          {received ?? '(waiting…)'}
        </Text>
        <Text style={styles.label}>WebView baggage</Text>
        <Text style={styles.value} selectable>
          {baggage ?? '-'}
        </Text>
        <Text
          testID="webview-automatic-trace-status"
          style={[styles.status, connected ? styles.match : styles.pending]}>
          {connected ? 'WebView trace connected automatically ✓' : 'WebView trace not connected'}
        </Text>
      </View>
      <WebView
        source={source}
        injectedJavaScript={READ_BACK_INJECTED_TRACE}
        onMessage={event => {
          try {
            const data = JSON.parse(event.nativeEvent.data);
            setReceived(data.sentryTrace ?? '(none — not injected)');
            setBaggage(data.baggage ?? null);
          } catch {
            // ignore non-JSON messages from the page
          }
        }}
        style={styles.webview}
      />
    </View>
  );
};

export default WebviewAutomaticScreen;

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  panel: {
    padding: 16,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#ccc',
  },
  label: {
    fontSize: 12,
    fontWeight: '600',
    color: '#888',
    marginTop: 8,
  },
  value: {
    fontSize: 13,
    fontFamily: 'Courier',
    color: '#1e1b2e',
  },
  status: {
    marginTop: 12,
    fontSize: 14,
    fontWeight: '600',
  },
  match: {
    color: '#2e7d32',
  },
  pending: {
    color: '#b26a00',
  },
  webview: {
    flex: 1,
  },
});
