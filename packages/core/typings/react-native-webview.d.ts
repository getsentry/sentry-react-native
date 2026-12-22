/**
 * `react-native-webview` is not a dependency of the SDK. Only the automatic WebView tracing
 * shim (`src/js/tracing/reactNativeWebViewShim.ts`) imports it, in apps that use it, when
 * Sentry's Metro config redirects `react-native-webview` imports to the shim. These
 * declarations cover what the shim uses.
 */
declare module 'react-native-webview' {
  const WebView: object;
  export { WebView };
  export default WebView;
}
