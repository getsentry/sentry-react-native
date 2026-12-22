import { getClient, getTraceData } from '@sentry/core';
import { render } from '@testing-library/react-native';
import * as React from 'react';

import { sentryWebViewProps, WEBVIEW_INTEGRATION_NAME } from '../../src/js/tracing/webview';
import { wrapWebViewForAutomaticTracing } from '../../src/js/tracing/webviewAutomatic';

jest.mock('@sentry/core', () => {
  const actual = jest.requireActual('@sentry/core');
  return {
    ...actual,
    getTraceData: jest.fn(),
    getClient: jest.fn(),
  };
});

const mockGetTraceData = getTraceData as jest.Mock;
const mockGetClient = getClient as jest.Mock;

const SENTRY_TRACE = 'd4cda95b652f4a1592b449d5929fda1b-6e0c63257de34c92-1';
const OTHER_SENTRY_TRACE = '0123456789abcdef0123456789abcdef-0123456789abcdef-1';

type Props = Record<string, unknown>;

/** Stands in for `react-native-webview`'s `WebView`: records the props of each render. */
function createFakeWebView(): {
  FakeWebView: React.ForwardRefExoticComponent<Props & React.RefAttributes<unknown>> & {
    isFileUploadSupported: () => Promise<boolean>;
  };
  renders: Props[];
} {
  const renders: Props[] = [];
  const Component = React.forwardRef<unknown, Props>((props, ref) => {
    renders.push(props);
    React.useImperativeHandle(ref, () => ({ reload: 'fake-reload' }));
    return null;
  });
  Component.displayName = 'WebView';
  const FakeWebView = Object.assign(Component, { isFileUploadSupported: async () => true });
  return { FakeWebView, renders };
}

function mockClient(options: Props): { addIntegration: jest.Mock } {
  const addIntegration = jest.fn();
  mockGetClient.mockReturnValue({
    getOptions: () => options,
    getIntegrationByName: () => undefined,
    addIntegration,
  });
  return { addIntegration };
}

describe('wrapWebViewForAutomaticTracing', () => {
  beforeEach(() => {
    mockGetTraceData.mockReturnValue({ 'sentry-trace': SENTRY_TRACE });
  });

  afterEach(() => {
    jest.resetAllMocks();
  });

  describe('without the webViewTracing option', () => {
    it('renders the original WebView with unchanged props', () => {
      mockClient({});
      const { FakeWebView, renders } = createFakeWebView();
      const WebView = wrapWebViewForAutomaticTracing(FakeWebView);
      const onMessage = jest.fn();

      render(<WebView source={{ uri: 'https://example.com' }} onMessage={onMessage} />);

      expect(renders[0]).toEqual({ source: { uri: 'https://example.com' }, onMessage });
    });

    it('renders the original WebView when there is no client', () => {
      mockGetClient.mockReturnValue(undefined);
      const { FakeWebView, renders } = createFakeWebView();
      const WebView = wrapWebViewForAutomaticTracing(FakeWebView);

      render(<WebView source={{ uri: 'https://example.com' }} />);

      expect(renders[0]).toEqual({ source: { uri: 'https://example.com' } });
    });

    it('renders the original WebView when allowedHosts is empty', () => {
      mockClient({ webViewTracing: { allowedHosts: [] } });
      const { FakeWebView, renders } = createFakeWebView();
      const WebView = wrapWebViewForAutomaticTracing(FakeWebView);

      render(<WebView source={{ uri: 'https://example.com' }} />);

      expect(renders[0]).toEqual({ source: { uri: 'https://example.com' } });
    });
  });

  describe('with the webViewTracing option', () => {
    it('injects the trace for the allowed hosts and adds the onMessage Android needs', () => {
      mockClient({ webViewTracing: { allowedHosts: ['example.com'] } });
      const { FakeWebView, renders } = createFakeWebView();
      const WebView = wrapWebViewForAutomaticTracing(FakeWebView);

      render(<WebView source={{ uri: 'https://example.com' }} />);

      const script = renders[0]?.injectedJavaScriptBeforeContentLoaded as string;
      expect(script).toContain(JSON.stringify(SENTRY_TRACE));
      expect(script).toContain(JSON.stringify(['example.com']));
      expect(renders[0]?.onMessage).toEqual(expect.any(Function));
    });

    it('injects the same script as sentryWebViewProps', () => {
      mockClient({ webViewTracing: { allowedHosts: ['example.com'] } });
      const { FakeWebView, renders } = createFakeWebView();
      const WebView = wrapWebViewForAutomaticTracing(FakeWebView);

      render(<WebView source={{ uri: 'https://example.com' }} />);

      expect(renders[0]?.injectedJavaScriptBeforeContentLoaded).toBe(
        sentryWebViewProps({ allowedHosts: ['example.com'] }).injectedJavaScriptBeforeContentLoaded,
      );
    });

    it("runs the app's own script after Sentry's and keeps the app's onMessage", () => {
      mockClient({ webViewTracing: { allowedHosts: ['example.com'] } });
      const { FakeWebView, renders } = createFakeWebView();
      const WebView = wrapWebViewForAutomaticTracing(FakeWebView);
      const onMessage = jest.fn();

      render(
        <WebView
          source={{ uri: 'https://example.com' }}
          injectedJavaScriptBeforeContentLoaded="window.appScript = true;"
          onMessage={onMessage}
        />,
      );

      const script = renders[0]?.injectedJavaScriptBeforeContentLoaded as string;
      expect(script).toContain(JSON.stringify(SENTRY_TRACE));
      expect(script.endsWith('\nwindow.appScript = true;')).toBe(true);
      expect(renders[0]?.onMessage).toBe(onMessage);
    });

    it('keeps the trace of the mount across re-renders', () => {
      mockClient({ webViewTracing: { allowedHosts: ['example.com'] } });
      const { FakeWebView, renders } = createFakeWebView();
      const WebView = wrapWebViewForAutomaticTracing(FakeWebView);

      const { rerender } = render(<WebView source={{ uri: 'https://example.com' }} />);
      mockGetTraceData.mockReturnValue({ 'sentry-trace': OTHER_SENTRY_TRACE });
      rerender(<WebView source={{ uri: 'https://example.com' }} style={{ flex: 1 }} />);

      expect(renders).toHaveLength(2);
      expect(renders[1]?.injectedJavaScriptBeforeContentLoaded).toBe(renders[0]?.injectedJavaScriptBeforeContentLoaded);
      expect(renders[1]?.injectedJavaScriptBeforeContentLoaded).not.toContain(OTHER_SENTRY_TRACE);
    });

    it('steps aside when the WebView already uses sentryWebViewProps', () => {
      mockClient({ webViewTracing: { allowedHosts: ['example.com'] } });
      const { FakeWebView, renders } = createFakeWebView();
      const WebView = wrapWebViewForAutomaticTracing(FakeWebView);
      const manualProps = sentryWebViewProps({ allowedHosts: ['other.example.org'] });

      render(<WebView source={{ uri: 'https://other.example.org' }} {...manualProps} />);

      expect(renders[0]?.injectedJavaScriptBeforeContentLoaded).toBe(manualProps.injectedJavaScriptBeforeContentLoaded);
      expect(renders[0]?.onMessage).toBe(manualProps.onMessage);
    });

    it('renders without the trace when there is no active trace', () => {
      mockClient({ webViewTracing: { allowedHosts: ['example.com'] } });
      mockGetTraceData.mockReturnValue({});
      const { FakeWebView, renders } = createFakeWebView();
      const WebView = wrapWebViewForAutomaticTracing(FakeWebView);

      render(<WebView source={{ uri: 'https://example.com' }} />);

      expect(renders[0]).toEqual({ source: { uri: 'https://example.com' } });
    });

    it('records the WebView feature marker', () => {
      const { addIntegration } = mockClient({ webViewTracing: { allowedHosts: ['example.com'] } });
      const { FakeWebView } = createFakeWebView();
      const WebView = wrapWebViewForAutomaticTracing(FakeWebView);

      render(<WebView source={{ uri: 'https://example.com' }} />);

      expect(addIntegration).toHaveBeenCalledWith({ name: WEBVIEW_INTEGRATION_NAME });
    });

    it('renders the original WebView when reading the client options throws', () => {
      mockGetClient.mockReturnValue({
        getOptions: () => {
          throw new Error('broken client');
        },
      });
      const { FakeWebView, renders } = createFakeWebView();
      const WebView = wrapWebViewForAutomaticTracing(FakeWebView);

      render(<WebView source={{ uri: 'https://example.com' }} />);

      expect(renders[0]).toEqual({ source: { uri: 'https://example.com' } });
    });
  });

  describe('the wrapped component', () => {
    it('forwards the ref to the original WebView', () => {
      mockClient({ webViewTracing: { allowedHosts: ['example.com'] } });
      const { FakeWebView } = createFakeWebView();
      const WebView = wrapWebViewForAutomaticTracing(FakeWebView);
      const ref = React.createRef<{ reload: string }>();

      render(<WebView ref={ref} source={{ uri: 'https://example.com' }} />);

      expect(ref.current?.reload).toBe('fake-reload');
    });

    it('keeps the statics and the display name of the original WebView', async () => {
      const { FakeWebView } = createFakeWebView();

      const WebView = wrapWebViewForAutomaticTracing(FakeWebView);

      await expect(WebView.isFileUploadSupported()).resolves.toBe(true);
      expect(WebView.displayName).toBe('WebView');
      expect(WebView).not.toBe(FakeWebView);
    });
  });
});
