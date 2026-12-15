import { stallTrackingIntegration } from '../../../../src/js/tracing/integrations/stalltracking';

type StallTrackingWithTestProperties = ReturnType<typeof stallTrackingIntegration> & {
  isTracking: boolean;
  _internalState: {
    isBackground: boolean;
    lastIntervalMs: number;
    timeout: ReturnType<typeof setTimeout> | null;
    iteration: () => void;
  };
};

describe('Iteration', () => {
  it('Stall tracking does not set _timeout when isTracking is false', () => {
    const stallTracking = stallTrackingIntegration() as StallTrackingWithTestProperties;
    stallTracking['isTracking'] = false;
    stallTracking['_internalState']['isBackground'] = false;
    stallTracking['_internalState']['lastIntervalMs'] = Date.now() - 1000; // Force a timeout
    jest.useFakeTimers({
      advanceTimers: true,
      doNotFake: ['performance'], // Keep real performance API
    });
    // Invokes the private _interaction function.
    stallTracking['_internalState']['iteration']();
    expect(stallTracking['_internalState']['timeout']).toBeNull();
  });
  it('Stall tracking does not set _timeout when isBackground is true', () => {
    const stallTracking = stallTrackingIntegration() as StallTrackingWithTestProperties;
    stallTracking['isTracking'] = true;
    stallTracking['_internalState']['isBackground'] = true;
    stallTracking['_internalState']['lastIntervalMs'] = Date.now() - 1000; // Force a timeout
    jest.useFakeTimers({
      advanceTimers: true,
      doNotFake: ['performance'], // Keep real performance API
    });
    // Invokes the private _interaction function.
    stallTracking['_internalState']['iteration']();
    expect(stallTracking['_internalState']['timeout']).toBeNull();
  });
  it('Stall tracking should set _timeout when isTracking is true and isBackground false', () => {
    const stallTracking = stallTrackingIntegration() as StallTrackingWithTestProperties;
    stallTracking['isTracking'] = true;
    stallTracking['_internalState']['isBackground'] = false;
    jest.useFakeTimers({
      advanceTimers: true,
      doNotFake: ['performance'], // Keep real performance API
    });
    stallTracking['_internalState']['lastIntervalMs'] = Date.now(); // Force a timeout
    // Invokes the private _interaction function.
    stallTracking['_internalState']['iteration']();
    expect(stallTracking['_internalState']['timeout']).toBeDefined();
  });
});
