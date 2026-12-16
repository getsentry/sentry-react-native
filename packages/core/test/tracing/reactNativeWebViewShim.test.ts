import * as React from 'react';

const FakeWebView = Object.assign(
  React.forwardRef(() => null),
  { isFileUploadSupported: async () => true },
);

jest.mock(
  'react-native-webview',
  () => ({
    __esModule: true,
    WebView: FakeWebView,
    default: FakeWebView,
    FileDownload: 'file-download-export',
  }),
  { virtual: true },
);

describe('reactNativeWebViewShim', () => {
  it('exports a wrapped WebView as the named and the default export', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const shim = require('../../src/js/tracing/reactNativeWebViewShim');

    expect(shim.WebView).not.toBe(FakeWebView);
    expect(shim.default).toBe(shim.WebView);
    expect(shim.WebView.isFileUploadSupported).toBe(FakeWebView.isFileUploadSupported);
  });

  it('re-exports the other exports of react-native-webview', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const shim = require('../../src/js/tracing/reactNativeWebViewShim');

    expect(shim.FileDownload).toBe('file-download-export');
  });
});
