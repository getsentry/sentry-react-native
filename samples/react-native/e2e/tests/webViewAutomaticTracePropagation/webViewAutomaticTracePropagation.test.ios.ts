import { describe, it } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

import { maestro } from '../../utils/maestro';

/**
 * Prints the texts on screen, so a failure shows how far the trace got:
 * "(none — not injected)" means the page never saw the injected meta tag, and a trace
 * with a different trace id means the native SDK injected a trace other than the
 * one active in React Native.
 */
function printScreenTexts(): void {
  try {
    const hierarchy = execFileSync('maestro', ['hierarchy'], {
      cwd: path.join(__dirname, '../..'),
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      timeout: 120000,
    });
    const texts = [...hierarchy.matchAll(/"(?:text|accessibilityText|hintText)"\s*:\s*"([^"]+)"/g)].map(
      match => match[1],
    );
    console.log('Screen texts after the automatic WebView flow failed:\n' + texts.join('\n'));
  } catch (e) {
    console.log('Could not read the screen hierarchy:', e);
  }
}

// iOS only: on Android the automatic propagation needs a page loaded from an https
// URL, which the offline E2E environment can't serve (see WebviewAutomaticScreen).
describe('Automatic WebView trace propagation', () => {
  it('injects the trace into a WebView on an allowed host without sentryWebViewProps', async () => {
    try {
      await maestro('tests/webViewAutomaticTracePropagation/webViewAutomaticTracePropagation.test.yml');
    } catch (error) {
      printScreenTexts();
      throw error;
    }
  }, 240000);
});
