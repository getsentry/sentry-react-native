const baseConfig = require('./jest.config.base');

/** @type {import('@jest/types').Config.InitialOptions} */
module.exports = {
  ...baseConfig,
  globals: { E2E_PLATFORM: 'android' },
  testMatch: ['<rootDir>/e2e/**/*.test.android.native.ts'],
};
