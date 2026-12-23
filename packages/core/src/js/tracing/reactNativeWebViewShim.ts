/**
 * Sentry's Metro config resolves `react-native-webview` imports to this module on Android and
 * iOS (see `withSentryWebViewResolver`). It re-exports `react-native-webview` with its `WebView`
 * wrapped, so the `webViewTracing` option connects every WebView without changes to the app's
 * code. Without the option, the wrapped `WebView` renders the original one unchanged.
 *
 * The SDK itself never imports this module, so apps that don't use `react-native-webview`
 * don't bundle it.
 */
import * as ReactNativeWebView from 'react-native-webview';

import { wrapWebViewForAutomaticTracing } from './webviewAutomatic';

export * from 'react-native-webview';

const WebView = wrapWebViewForAutomaticTracing(ReactNativeWebView.WebView);

export { WebView };
export default WebView;
