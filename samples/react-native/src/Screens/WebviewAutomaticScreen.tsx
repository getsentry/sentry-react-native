import { getTraceData } from '@sentry/core';
import * as React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { WebView } from 'react-native-webview';

import { getCurrentDsn, SENTRY_INTERNAL_DSN } from '../dsn';
import { buildDemoPage } from './WebviewScreen';

/**
 * The host in the `webViewTracing` option (App.tsx). The inline page is loaded under
 * this host's `baseUrl`, so its `location.hostname` matches.
 *
 * This screen doesn't call `sentryWebViewProps`: Sentry's Metro config resolves
 * `react-native-webview` to a `WebView` that applies the `webViewTracing` option.
 */
export const AUTOMATIC_WEBVIEW_HOST = 'sentry-webview-auto.local';

const WebviewAutomaticScreen = () => {
  // The WebView mounts in the same commit, so it injects the trace read here.
  const [rnTrace] = React.useState(() => getTraceData()['sentry-trace']);
  const [received, setReceived] = React.useState<string | null>(null);

  const connected = received != null && received === rnTrace;

  const demoPage = React.useMemo(() => buildDemoPage(getCurrentDsn() ?? SENTRY_INTERNAL_DSN), []);

  return (
    <View style={styles.container}>
      <View style={styles.panel}>
        <Text style={styles.label}>React Native trace</Text>
        <Text style={styles.value} selectable>
          {rnTrace ?? '(no active trace)'}
        </Text>
        <Text style={styles.label}>WebView received</Text>
        <Text testID="webview-automatic-received" style={styles.value} selectable>
          {received ?? '(waiting…)'}
        </Text>
        <Text
          testID="webview-automatic-trace-status"
          style={[styles.status, connected ? styles.match : styles.pending]}>
          {connected ? 'WebView trace connected automatically ✓' : 'WebView trace not connected'}
        </Text>
      </View>
      <WebView
        source={{ html: demoPage, baseUrl: `https://${AUTOMATIC_WEBVIEW_HOST}/` }}
        onMessage={event => {
          try {
            const data = JSON.parse(event.nativeEvent.data);
            setReceived(data.sentryTrace ?? '(none)');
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
