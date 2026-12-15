import type { Client } from '@sentry/core';
import type { AppStateStatus } from 'react-native';

import { timestampInSeconds } from '@sentry/core';
import { AppState } from 'react-native';

/** Caps the memory of a history. */
const MAX_HISTORY_LENGTH = 50;

export interface Change<T> {
  /** In seconds, on the SDK clock. */
  timestamp: number;
  value: T;
}

/** Adds an item to a history and drops the oldest item above the cap. */
export const pushToHistory = <T>(history: T[], item: T): void => {
  history.push(item);
  if (history.length > MAX_HISTORY_LENGTH) {
    history.shift();
  }
};

/** Returns the value of a history at a time on the SDK clock. */
export const valueAt = <T>(changes: Change<T>[], timestamp: number): T | undefined => {
  for (let i = changes.length - 1; i >= 0; i--) {
    const change = changes[i];
    if (change && change.timestamp <= timestamp) {
      return change.value;
    }
  }
  return undefined;
};

/**
 * Records the app state changes until the client closes. Returns a function that tells if the app was in the
 * foreground at a time on the SDK clock, or `undefined` when the state was unknown.
 */
export const recordForegroundHistory = (client: Client): ((timestamp: number) => boolean | undefined) => {
  const appStates: Change<AppStateStatus>[] = [{ timestamp: -Infinity, value: AppState.currentState }];
  const subscription = AppState.addEventListener('change', (state: AppStateStatus) => {
    pushToHistory(appStates, { timestamp: timestampInSeconds(), value: state });
  });
  client.on('close', () => subscription.remove());

  return timestamp => {
    const appState = valueAt(appStates, timestamp);
    return appState && appState !== 'unknown' ? appState === 'active' : undefined;
  };
};
