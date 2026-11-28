import { describe, it, beforeAll, expect, afterAll } from '@jest/globals';
import { Envelope, EventItem } from '@sentry/core';

import {
  createSentryServer,
  containingEventWithExceptionType,
} from '../../utils/mockedSentryServer';
import { getItemOfTypeFrom } from '../../utils/event';
import { maestro } from '../../utils/maestro';

describe('Capture native crash at crash time (Android native backend)', () => {
  let sentryServer = createSentryServer();

  let envelope: Envelope;

  beforeAll(async () => {
    await sentryServer.start();

    const envelopePromise = sentryServer.waitForEnvelope(
      containingEventWithExceptionType('SIGSEGV'),
    );

    // The flow never relaunches the app, so only the crash service can send
    // the crash.
    await maestro(
      'tests/captureNativeCrash/captureNativeCrash.test.android.native.yml',
    );

    envelope = await envelopePromise;
  }, 240000); // 240 seconds timeout

  afterAll(async () => {
    await sentryServer.close();
  });

  it('envelope contains fatal native crash event', async () => {
    const item = getItemOfTypeFrom<EventItem>(envelope, 'event');

    expect(item).toEqual([
      expect.objectContaining({
        type: 'event',
      }),
      expect.objectContaining({
        level: 'fatal',
        platform: 'native',
        sdk: expect.objectContaining({
          name: 'sentry.native.android.react-native',
        }),
        exception: {
          values: [
            expect.objectContaining({
              type: 'SIGSEGV',
              mechanism: expect.objectContaining({
                type: 'signalhandler',
                handled: false,
              }),
            }),
          ],
        },
      }),
    ]);
  });
});
