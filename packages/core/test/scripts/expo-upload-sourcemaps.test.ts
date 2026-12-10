import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const SCRIPTS_DIR = path.resolve(__dirname, '../../scripts');
const EXPO_UPLOAD_SCRIPT = path.join(SCRIPTS_DIR, 'expo-upload-sourcemaps.js');

describe('expo-upload-sourcemaps.js', () => {
  let tempDir: string;
  let outputDir: string;
  let mockSentryCliScript: string;

  beforeEach(() => {
    // Create temporary directories for test artifacts
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'expo-upload-test-'));
    outputDir = path.join(tempDir, 'dist');
    fs.mkdirSync(outputDir, { recursive: true });

    // Create a mock Sentry CLI script
    mockSentryCliScript = path.join(tempDir, 'mock-sentry-cli');
    const mockCliContent = `#!/usr/bin/env node
const args = process.argv.slice(2);
const output = process.env.MOCK_CLI_OUTPUT || 'Mock upload successful';

// Echo the arguments to verify they're passed correctly
console.log('Arguments received:', JSON.stringify(args));
console.log('SENTRY_FORCE_ENV_TOKEN=' + process.env.SENTRY_FORCE_ENV_TOKEN);
console.log(output);

const exitCode = parseInt(process.env.MOCK_CLI_EXIT_CODE || '0');
process.exit(exitCode);
`;
    fs.writeFileSync(mockSentryCliScript, mockCliContent);
    fs.chmodSync(mockSentryCliScript, '755');
  });

  afterEach(() => {
    // Clean up temp directory
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  const createAssets = (filenames: string[]) => {
    filenames.forEach(filename => {
      const filePath = path.join(outputDir, filename);
      if (filename.endsWith('.map')) {
        // Create a valid sourcemap with debug_id
        fs.writeFileSync(
          filePath,
          JSON.stringify({
            version: 3,
            sources: ['index.js'],
            names: [],
            mappings: 'AAAA',
            debugId: 'test-debug-id-123',
          }),
        );
      } else {
        // Create a simple JS file
        fs.writeFileSync(filePath, '// Mock bundle file');
      }
    });
  };

  const runScript = (env: Record<string, string> = {}): { stdout: string; stderr: string; exitCode: number } => {
    const defaultEnv = {
      SENTRY_ORG: 'test-org',
      SENTRY_PROJECT: 'test-project',
      SENTRY_URL: 'https://sentry.io/',
      SENTRY_AUTH_TOKEN: 'test-token',
      SENTRY_CLI_EXECUTABLE: mockSentryCliScript,
      // Skip expo config loading
      EXPO_PUBLIC_SKIP_CONFIG: 'true',
    };

    try {
      const result = spawnSync(process.execPath, [EXPO_UPLOAD_SCRIPT, outputDir], {
        env: { ...process.env, ...defaultEnv, ...env },
        encoding: 'utf8',
      });

      return {
        stdout: result.stdout || '',
        stderr: result.stderr || '',
        exitCode: result.status || 0,
      };
    } catch (error: any) {
      return {
        stdout: error.stdout?.toString() || '',
        stderr: error.stderr?.toString() || '',
        exitCode: error.status || 1,
      };
    }
  };

  const receivedArgs = (stdout: string): string[] => {
    const argsMatch = stdout.match(/Arguments received: (.+)/);
    expect(argsMatch).not.toBeNull();
    return JSON.parse(argsMatch![1]);
  };

  describe('basic functionality', () => {
    it('successfully uploads normal bundles and sourcemaps', () => {
      createAssets(['bundle.js', 'bundle.js.map']);

      const result = runScript({
        MOCK_CLI_EXIT_CODE: '0',
        MOCK_CLI_OUTPUT: 'Upload successful',
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Upload successful');
      expect(result.stdout).toContain('Uploaded bundles and sourcemaps to Sentry successfully');
    });

    it('handles multiple bundles', () => {
      createAssets(['bundle1.js', 'bundle1.js.map', 'bundle2.js', 'bundle2.js.map']);

      const result = runScript({
        MOCK_CLI_EXIT_CODE: '0',
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Uploaded bundles and sourcemaps to Sentry successfully');
    });

    it('uploads the output directory with one sourcemap upload', () => {
      createAssets(['bundle.js', 'bundle.js.map']);

      const result = runScript({
        MOCK_CLI_EXIT_CODE: '0',
      });

      expect(result.exitCode).toBe(0);
      expect(receivedArgs(result.stdout)).toEqual([
        'sourcemap',
        'upload',
        outputDir,
        '--ext',
        '.js,.hbc',
        '--no-rewrite',
        '--allow-empty',
        '--no-wait',
      ]);
    });

    it('lets the auth token win over a stored login', () => {
      createAssets(['bundle.js', 'bundle.js.map']);

      const result = runScript({
        MOCK_CLI_EXIT_CODE: '0',
      });

      expect(result.stdout).toContain('SENTRY_FORCE_ENV_TOKEN=1');
    });

    it('exits with error when the output directory does not exist', () => {
      fs.rmSync(outputDir, { recursive: true, force: true });

      const result = runScript({
        MOCK_CLI_EXIT_CODE: '0',
      });

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('does not exist');
      expect(result.stdout).not.toContain('Arguments received:');
    });

    it('exits with error when the Sentry CLI fails', () => {
      createAssets(['bundle.js', 'bundle.js.map']);

      const result = runScript({
        MOCK_CLI_EXIT_CODE: '1',
        MOCK_CLI_OUTPUT: 'Upload failed: Network error',
      });

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('Upload failed: Network error');
    });
  });

  describe('security: command injection prevention', () => {
    it('passes an output directory with spaces and shell metacharacters as one argument', () => {
      outputDir = path.join(tempDir, 'dist with spaces (test)');
      fs.mkdirSync(outputDir, { recursive: true });
      createAssets(['bundle.js', 'bundle.js.map']);

      const result = runScript({
        MOCK_CLI_EXIT_CODE: '0',
      });

      expect(result.exitCode).toBe(0);
      expect(receivedArgs(result.stdout)[2]).toBe(outputDir);
    });
  });

  describe('Hermes support', () => {
    it('uploads Hermes bytecode bundles without rewriting them', () => {
      createAssets(['bundle.hbc', 'bundle.hbc.map']);

      const result = runScript({
        MOCK_CLI_EXIT_CODE: '0',
      });

      expect(result.exitCode).toBe(0);
      const args = receivedArgs(result.stdout);
      expect(args[args.indexOf('--ext') + 1]).toContain('.hbc');
      expect(args).toContain('--no-rewrite');
    });
  });

  describe('Sentry CLI v3', () => {
    const allReceivedArgs = (stdout: string): string[][] =>
      [...stdout.matchAll(/Arguments received: (.+)/g)].map(match => JSON.parse(match[1]));

    /** Writes a mock CLI that prints `version` for `--version` and its arguments otherwise. */
    const writeMockCli = (file: string, version: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(
        file,
        `#!/usr/bin/env node
if (process.argv[2] === '--version') { console.log(${JSON.stringify(version)}); process.exit(0); }
console.log('Arguments received:', JSON.stringify(process.argv.slice(2)));
`,
      );
      fs.chmodSync(file, '755');
      return file;
    };

    it('uploads each bundle with its sourcemap with a v3 SENTRY_CLI_EXECUTABLE', () => {
      createAssets(['bundle.js', 'bundle.js.map', 'index.hbc', 'index.hbc.map']);
      const v3Cli = writeMockCli(path.join(tempDir, 'sentry-cli'), 'sentry-cli 3.8.2');

      const result = runScript({ SENTRY_CLI_EXECUTABLE: v3Cli });

      expect(result.exitCode).toBe(0);
      expect(allReceivedArgs(result.stdout)).toEqual([
        ['sourcemaps', 'upload', path.join(outputDir, 'bundle.js'), path.join(outputDir, 'bundle.js.map')],
        [
          'sourcemaps',
          'upload',
          '--debug-id-reference',
          path.join(outputDir, 'index.hbc'),
          path.join(outputDir, 'index.hbc.map'),
        ],
      ]);
      expect(result.stdout).toContain('Uploaded bundles and sourcemaps to Sentry successfully');
    });

    it('escapes glob characters in the paths, so Expo Router dynamic routes are uploaded', () => {
      createAssets(['[...path]+api.js', '[...path]+api.js.map', 'a*b?.js', 'a*b?.js.map']);
      const v3Cli = writeMockCli(path.join(tempDir, 'sentry-cli'), 'sentry-cli 3.8.2');

      const result = runScript({ SENTRY_CLI_EXECUTABLE: v3Cli });

      expect(result.exitCode).toBe(0);
      expect(allReceivedArgs(result.stdout)).toEqual(
        expect.arrayContaining([
          [
            'sourcemaps',
            'upload',
            path.join(outputDir, '[[]...path[]]+api.js'),
            path.join(outputDir, '[[]...path[]]+api.js.map'),
          ],
          ['sourcemaps', 'upload', path.join(outputDir, 'a[*]b[?].js'), path.join(outputDir, 'a[*]b[?].js.map')],
        ]),
      );
    });

    describe('without SENTRY_CLI_EXECUTABLE', () => {
      let script: string;

      // A copy of the uploader in a package with mock `sentry` (v4) and `@sentry/cli` (v3) packages.
      beforeEach(() => {
        const packageDir = path.join(tempDir, 'package');
        script = path.join(packageDir, 'cli.js');
        fs.mkdirSync(packageDir, { recursive: true });
        fs.copyFileSync(path.resolve(__dirname, '../../../expo-upload-sourcemaps/cli.js'), script);
        writeMockCli(path.join(packageDir, 'node_modules', '@sentry', 'cli', 'bin', 'sentry-cli'), 'sentry-cli 3.8.2');
        writeMockCli(path.join(packageDir, 'node_modules', 'sentry', 'bin.cjs'), '4.0.0');
        fs.writeFileSync(
          path.join(packageDir, 'node_modules', 'sentry', 'index.js'),
          "exports.getPath = () => require('path').join(__dirname, 'bin.cjs');\n",
        );
        createAssets(['bundle.js', 'bundle.js.map']);
      });

      const runCopy = (nodeVersion: string, env: Record<string, string> = { SENTRY_CLI_V4: '1' }) => {
        const preload = path.join(tempDir, 'node-version.js');
        fs.writeFileSync(preload, `Object.defineProperty(process.versions, 'node', { value: '${nodeVersion}' });\n`);
        return spawnSync(process.execPath, ['-r', preload, script, outputDir], {
          env: {
            ...process.env,
            SENTRY_ORG: 'test-org',
            SENTRY_PROJECT: 'test-project',
            SENTRY_URL: 'https://sentry.io/',
            SENTRY_AUTH_TOKEN: 'test-token',
            SENTRY_CLI_EXECUTABLE: undefined,
            SENTRY_CLI_V4: undefined,
            ...env,
          },
          encoding: 'utf8',
        });
      };

      it('uses the @sentry/cli package by default', () => {
        const result = runCopy('22.15.0', {});

        expect(result.status).toBe(0);
        expect(allReceivedArgs(result.stdout)).toEqual([
          ['sourcemaps', 'upload', path.join(outputDir, 'bundle.js'), path.join(outputDir, 'bundle.js.map')],
        ]);
      });

      it('falls back to the sentry package when the @sentry/cli package is not installed', () => {
        fs.rmSync(path.join(path.dirname(script), 'node_modules', '@sentry', 'cli'), { recursive: true });

        const result = runCopy('22.15.0', {});

        expect(result.status).toBe(0);
        expect(allReceivedArgs(result.stdout)[0]?.slice(0, 2)).toEqual(['sourcemap', 'upload']);
      });

      it('uses the sentry package on Node.js 22.15 and later', () => {
        const result = runCopy('22.15.0');

        expect(result.status).toBe(0);
        expect(allReceivedArgs(result.stdout)[0]?.slice(0, 2)).toEqual(['sourcemap', 'upload']);
      });

      it('uses the sentry package on Node.js 20 when its SQLite driver is installed', () => {
        const driverDir = path.join(path.dirname(script), 'node_modules', '@sentry', 'cli-sqlite-wasm');
        fs.mkdirSync(driverDir, { recursive: true });
        fs.writeFileSync(
          path.join(driverDir, 'package.json'),
          '{ "name": "@sentry/cli-sqlite-wasm", "main": "index.js" }\n',
        );
        fs.writeFileSync(path.join(driverDir, 'index.js'), '');

        const result = runCopy('20.0.0');

        expect(result.status).toBe(0);
        expect(allReceivedArgs(result.stdout)[0]?.slice(0, 2)).toEqual(['sourcemap', 'upload']);
      });

      it('falls back to the @sentry/cli package before Node.js 22.15 without the SQLite driver', () => {
        const result = runCopy('22.14.0');

        expect(result.status).toBe(0);
        expect(allReceivedArgs(result.stdout)).toEqual([
          ['sourcemaps', 'upload', path.join(outputDir, 'bundle.js'), path.join(outputDir, 'bundle.js.map')],
        ]);
      });

      it('falls back to the @sentry/cli package before Node.js 20', () => {
        const result = runCopy('18.20.0');

        expect(result.status).toBe(0);
        expect(allReceivedArgs(result.stdout)).toEqual([
          ['sourcemaps', 'upload', path.join(outputDir, 'bundle.js'), path.join(outputDir, 'bundle.js.map')],
        ]);
      });
    });
  });

  describe('environment variables', () => {
    it('requires SENTRY_AUTH_TOKEN', () => {
      createAssets(['bundle.js', 'bundle.js.map']);

      const result = spawnSync(process.execPath, [EXPO_UPLOAD_SCRIPT, outputDir], {
        env: {
          ...process.env,
          SENTRY_ORG: 'test-org',
          SENTRY_PROJECT: 'test-project',
          SENTRY_URL: 'https://sentry.io/',
          SENTRY_CLI_EXECUTABLE: mockSentryCliScript,
          // Explicitly unset SENTRY_AUTH_TOKEN
          SENTRY_AUTH_TOKEN: undefined,
        },
        encoding: 'utf8',
      });

      expect(result.status).toBe(1);
      expect(result.stdout || result.stderr).toContain('SENTRY_AUTH_TOKEN environment variable must be set');
    });

    it('requires output directory argument', () => {
      const result = spawnSync(process.execPath, [EXPO_UPLOAD_SCRIPT], {
        env: {
          ...process.env,
          SENTRY_ORG: 'test-org',
          SENTRY_PROJECT: 'test-project',
          SENTRY_URL: 'https://sentry.io/',
          SENTRY_AUTH_TOKEN: 'test-token',
          SENTRY_CLI_EXECUTABLE: mockSentryCliScript,
        },
        encoding: 'utf8',
        timeout: 5000, // Add timeout in case expo config hangs
      });

      expect(result.status).toBe(1);
      const output = result.stdout + result.stderr;
      expect(output).toContain('Provide the directory with your bundles and sourcemaps');
    });
  });

  describe('sentry.properties fallback', () => {
    const createSentryProperties = (dir: string, content: string) => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'sentry.properties'), content);
    };

    const runScriptWithCwd = (
      cwd: string,
      env: Record<string, string | undefined> = {},
    ): { stdout: string; stderr: string; exitCode: number } => {
      const defaultEnv = {
        SENTRY_AUTH_TOKEN: 'test-token',
        SENTRY_CLI_EXECUTABLE: mockSentryCliScript,
        NODE_PATH: path.join(tempDir, 'nonexistent_modules'),
      };

      const result = spawnSync(process.execPath, [EXPO_UPLOAD_SCRIPT, outputDir], {
        cwd,
        env: { ...process.env, ...defaultEnv, ...env },
        encoding: 'utf8',
        timeout: 10000,
      });

      return {
        stdout: result.stdout || '',
        stderr: result.stderr || '',
        exitCode: result.status || 0,
      };
    };

    it('reads config from android/sentry.properties when expo config is not available', () => {
      createAssets(['bundle.js', 'bundle.js.map']);
      createSentryProperties(
        path.join(tempDir, 'android'),
        'defaults.url=https://sentry.io/\ndefaults.org=props-org\ndefaults.project=props-project\n',
      );

      const result = runScriptWithCwd(tempDir, {
        SENTRY_ORG: undefined,
        SENTRY_PROJECT: undefined,
        SENTRY_URL: undefined,
        MOCK_CLI_EXIT_CODE: '0',
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Found sentry properties in');
      expect(result.stdout).toContain('android');
    });

    it('reads config from ios/sentry.properties when android is not available', () => {
      createAssets(['bundle.js', 'bundle.js.map']);
      createSentryProperties(
        path.join(tempDir, 'ios'),
        'defaults.url=https://sentry.io/\ndefaults.org=ios-org\ndefaults.project=ios-project\n',
      );

      const result = runScriptWithCwd(tempDir, {
        SENTRY_ORG: undefined,
        SENTRY_PROJECT: undefined,
        SENTRY_URL: undefined,
        MOCK_CLI_EXIT_CODE: '0',
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Found sentry properties in');
      expect(result.stdout).toContain('ios');
    });

    it('skips comment lines and empty lines in sentry.properties', () => {
      createAssets(['bundle.js', 'bundle.js.map']);
      createSentryProperties(
        path.join(tempDir, 'android'),
        '# This is a comment\ndefaults.url=https://sentry.io/\n\ndefaults.org=comment-org\n# Another comment\ndefaults.project=comment-project\n',
      );

      const result = runScriptWithCwd(tempDir, {
        SENTRY_ORG: undefined,
        SENTRY_PROJECT: undefined,
        SENTRY_URL: undefined,
        MOCK_CLI_EXIT_CODE: '0',
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Found sentry properties in');
    });

    it('fails with helpful message when no config source is available', () => {
      createAssets(['bundle.js', 'bundle.js.map']);

      const result = runScriptWithCwd(tempDir, {
        SENTRY_ORG: undefined,
        SENTRY_PROJECT: undefined,
        SENTRY_URL: undefined,
      });

      expect(result.exitCode).toBe(1);
      const output = result.stdout + result.stderr;
      expect(output).toContain('SENTRY_ORG');
      expect(output).toContain('SENTRY_PROJECT');
    });
  });

  describe('config._internal.sentryBuildProperties fallback (withSentry programmatic usage)', () => {
    const runScriptWithMockExpoConfig = (
      expoConfig: Record<string, unknown>,
      env: Record<string, string | undefined> = {},
    ): { stdout: string; stderr: string; exitCode: number } => {
      // Create a mock expo/bin/cli that outputs the given expo config as JSON
      const mockExpoCliDir = path.join(tempDir, 'node_modules', 'expo', 'bin');
      fs.mkdirSync(mockExpoCliDir, { recursive: true });
      fs.writeFileSync(
        path.join(mockExpoCliDir, 'cli'),
        `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('config') && args.includes('--json')) {
  process.stdout.write(${JSON.stringify(JSON.stringify(expoConfig))});
  process.exit(0);
}
process.exit(1);
`,
      );
      fs.chmodSync(path.join(mockExpoCliDir, 'cli'), '755');
      fs.writeFileSync(
        path.join(tempDir, 'node_modules', 'expo', 'package.json'),
        JSON.stringify({ name: 'expo', version: '0.0.0', bin: { expo: 'bin/cli' } }),
      );

      const defaultEnv = {
        SENTRY_AUTH_TOKEN: 'test-token',
        SENTRY_CLI_EXECUTABLE: mockSentryCliScript,
        NODE_PATH: path.join(tempDir, 'node_modules'),
      };

      const result = spawnSync(process.execPath, [EXPO_UPLOAD_SCRIPT, outputDir], {
        cwd: tempDir,
        env: { ...process.env, ...defaultEnv, ...env },
        encoding: 'utf8',
        timeout: 10000,
      });

      return {
        stdout: result.stdout || '',
        stderr: result.stderr || '',
        exitCode: result.status || 0,
      };
    };

    it('reads config from _internal.sentryBuildProperties when plugin is not in plugins array', () => {
      createAssets(['bundle.js', 'bundle.js.map']);

      const result = runScriptWithMockExpoConfig(
        {
          plugins: [['some-other-plugin', {}]],
          _internal: {
            sentryBuildProperties: {
              organization: 'internal-org',
              project: 'internal-project',
              url: 'https://sentry.io/',
            },
          },
        },
        {
          SENTRY_ORG: undefined,
          SENTRY_PROJECT: undefined,
          SENTRY_URL: undefined,
          MOCK_CLI_EXIT_CODE: '0',
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Uploaded bundles and sourcemaps to Sentry successfully');
    });

    it('prefers plugins array over _internal.sentryBuildProperties', () => {
      createAssets(['bundle.js', 'bundle.js.map']);

      const result = runScriptWithMockExpoConfig(
        {
          plugins: [
            [
              '@sentry/react-native/expo',
              { organization: 'plugin-org', project: 'plugin-project', url: 'https://sentry.io/' },
            ],
          ],
          _internal: {
            sentryBuildProperties: {
              organization: 'internal-org',
              project: 'internal-project',
              url: 'https://sentry.io/',
            },
          },
        },
        {
          SENTRY_ORG: undefined,
          SENTRY_PROJECT: undefined,
          SENTRY_URL: undefined,
          MOCK_CLI_EXIT_CODE: '0',
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('SENTRY_ORG resolved to plugin-org');
    });

    it('reads _internal.sentryBuildProperties even when plugins array is missing', () => {
      createAssets(['bundle.js', 'bundle.js.map']);

      const result = runScriptWithMockExpoConfig(
        {
          _internal: {
            sentryBuildProperties: {
              organization: 'no-plugins-org',
              project: 'no-plugins-project',
              url: 'https://sentry.io/',
            },
          },
        },
        {
          SENTRY_ORG: undefined,
          SENTRY_PROJECT: undefined,
          SENTRY_URL: undefined,
          MOCK_CLI_EXIT_CODE: '0',
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Uploaded bundles and sourcemaps to Sentry successfully');
    });
  });

  describe('expo resolution via cwd fallback (pnpm strict isolation)', () => {
    it('resolves expo from cwd when not resolvable from the script location', () => {
      createAssets(['bundle.js', 'bundle.js.map']);

      const expoConfig = {
        plugins: [
          ['@sentry/react-native/expo', { organization: 'cwd-org', project: 'cwd-project', url: 'https://sentry.io/' }],
        ],
      };

      // Place mock expo only under tempDir/node_modules — reachable via cwd, not via NODE_PATH
      const mockExpoCliDir = path.join(tempDir, 'node_modules', 'expo', 'bin');
      fs.mkdirSync(mockExpoCliDir, { recursive: true });
      fs.writeFileSync(
        path.join(mockExpoCliDir, 'cli'),
        `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('config') && args.includes('--json')) {
  process.stdout.write(${JSON.stringify(JSON.stringify(expoConfig))});
  process.exit(0);
}
process.exit(1);
`,
      );
      fs.chmodSync(path.join(mockExpoCliDir, 'cli'), '755');
      fs.writeFileSync(
        path.join(tempDir, 'node_modules', 'expo', 'package.json'),
        JSON.stringify({ name: 'expo', version: '0.0.0', bin: { expo: 'bin/cli' } }),
      );

      const result = spawnSync(process.execPath, [EXPO_UPLOAD_SCRIPT, outputDir], {
        cwd: tempDir,
        env: {
          ...process.env,
          SENTRY_AUTH_TOKEN: 'test-token',
          SENTRY_CLI_EXECUTABLE: mockSentryCliScript,
          SENTRY_ORG: undefined,
          SENTRY_PROJECT: undefined,
          SENTRY_URL: undefined,
          MOCK_CLI_EXIT_CODE: '0',
          NODE_PATH: path.join(tempDir, 'nonexistent_modules'),
        },
        encoding: 'utf8',
        timeout: 10000,
      });

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('SENTRY_ORG resolved to cwd-org');
    });
  });
});
