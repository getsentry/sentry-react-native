import type { Integration, StackFrame } from '@sentry/core';

import { rewriteFramesIntegration } from '@sentry/core';
import { Platform } from 'react-native';

import { isExpo, isHermesEnabled } from '../utils/environment';

export const ANDROID_DEFAULT_BUNDLE_NAME = 'app:///index.android.bundle';
export const IOS_DEFAULT_BUNDLE_NAME = 'app:///main.jsbundle';

/**
 * Hermes runtime bytecode (promise/async helpers such as `tryCallOne` and `step`).
 * The server recomputes `in_app` for `app:///` JavaScript frames from their path,
 * so the `node_modules` segment is what keeps these frames out of app.
 */
const HERMES_INTERNAL_BYTECODE_FILENAME = 'app:///node_modules/hermes/InternalBytecode.js';

/**
 * Creates React Native default rewrite frames integration
 * which appends app:// to the beginning of the filename
 * and removes file://, 'address at' prefixes, CodePush postfix,
 * and Expo bundle postfix.
 */
export function createReactNativeRewriteFrames(): Integration {
  return rewriteFramesIntegration({
    iteratee: (frame: StackFrame) => {
      if (frame.platform === 'java' || frame.platform === 'cocoa') {
        // Because platform is not required in StackFrame type
        // we assume that if not set it's javascript
        return frame;
      }

      if (!frame.filename) {
        return frame;
      }
      delete frame.abs_path;

      frame.filename = frame.filename
        .replace(/^file:\/\//, '')
        .replace(/^address at /, '')
        .replace(/^.*\/[^.]+(\.app|CodePush|.*(?=\/))/, '');

      if (frame.filename === '[native code]' || frame.filename === 'native') {
        return frame;
      }
      // Is React Native frame

      // Check Hermes Bytecode Frame and convert to 1-based column
      if (isHermesEnabled() && frame.lineno === 1 && frame.colno !== undefined) {
        // hermes bytecode columns are 0-based, while v8 and jsc are 1-based
        // Hermes frames without debug info have always line = 1 and col points to a bytecode pos
        // https://github.com/facebook/react/issues/21792#issuecomment-873171991
        frame.colno += 1;
      }

      // Hermes runtime bytecode is separate from the Expo application bundle.
      // `in_app` is kept for `beforeSend` and other client-side consumers; the server derives it from the path.
      if (frame.filename === 'InternalBytecode.js' || frame.filename === '/InternalBytecode.js') {
        frame.in_app = false;
        frame.filename = HERMES_INTERNAL_BYTECODE_FILENAME;
        return frame;
      }

      // Expo adds hash to the end of bundle names
      if (isExpo() && Platform.OS === 'android') {
        frame.filename = ANDROID_DEFAULT_BUNDLE_NAME;
        return frame;
      }

      if (isExpo() && Platform.OS === 'ios') {
        frame.filename = IOS_DEFAULT_BUNDLE_NAME;
        return frame;
      }

      const appPrefix = 'app://';
      // We always want to have a triple slash
      frame.filename =
        frame.filename.indexOf('/') === 0 ? `${appPrefix}${frame.filename}` : `${appPrefix}/${frame.filename}`;
      return frame;
    },
  });
}
