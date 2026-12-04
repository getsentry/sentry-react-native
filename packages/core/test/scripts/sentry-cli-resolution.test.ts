import * as fs from 'fs';
import * as path from 'path';

const CORE_DIR = path.resolve(__dirname, '../..');
const EXPO_UPLOAD_SOURCEMAPS_DIR = path.resolve(CORE_DIR, '../expo-upload-sourcemaps');
const RELATIVE_EXPO_UPLOAD_SOURCEMAPS_CLI_RESOLVER_PATH =
  "paths: [require.resolve('@sentry/expo-upload-sourcemaps/package.json')]";

// The Gradle and Xcode build steps resolve the CLI with scripts/sentry-cli-env.js, which resolves
// `sentry` from @sentry/react-native, so package managers with isolated dependencies find it.
describe('sentry CLI resolution', () => {
  it('resolves the CLI with sentry-cli-env.js on Android', () => {
    const gradleScript = fs.readFileSync(path.join(CORE_DIR, 'sentry.gradle.kts'), 'utf8');

    expect(gradleScript).toContain('/scripts/sentry-cli-env.js');
  });

  it('resolves the CLI with sentry-cli-env.js on iOS', () => {
    const xcodeScript = fs.readFileSync(path.join(CORE_DIR, 'scripts', 'sentry-xcode.sh'), 'utf8');
    const xcodeDebugFilesScript = fs.readFileSync(
      path.join(CORE_DIR, 'scripts', 'sentry-xcode-debug-files.sh'),
      'utf8',
    );

    expect(xcodeScript).toContain('/sentry-cli-env.js"');
    expect(xcodeDebugFilesScript).toContain('/sentry-cli-env.js"');
  });

  it('resolves the CLI relative to @sentry/expo-upload-sourcemaps in the Expo uploader', () => {
    const expoUploadSourcemapsScript = fs.readFileSync(path.join(EXPO_UPLOAD_SOURCEMAPS_DIR, 'cli.js'), 'utf8');

    expect(expoUploadSourcemapsScript).toContain("resolveFromThisPackage('sentry')");
    expect(expoUploadSourcemapsScript).toContain("resolveFromThisPackage('@sentry/cli/bin/sentry-cli')");
    expect(expoUploadSourcemapsScript).toContain(RELATIVE_EXPO_UPLOAD_SOURCEMAPS_CLI_RESOLVER_PATH);
  });
});
