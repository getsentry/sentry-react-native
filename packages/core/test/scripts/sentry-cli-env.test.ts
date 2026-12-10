import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const SENTRY_CLI_ENV_SCRIPT = path.resolve(__dirname, '../../scripts/sentry-cli-env.js');

// Variables the script reads, cleared so the developer's or CI's environment can't change the results.
const CLEARED_ENV_KEYS = [
  'SENTRY_AUTH_TOKEN',
  'SENTRY_ORG',
  'SENTRY_PROJECT',
  'SENTRY_URL',
  'SENTRY_FORCE_ENV_TOKEN',
  'SENTRY_LOG_LEVEL',
  'SENTRY_LOAD_DOTENV',
  'SENTRY_CLI_V4',
  'SENTRY_CLI_EXTRA_ARGS',
  'SENTRY_CLI_RN_XCODE_EXTRA_ARGS',
  'SENTRY_CLI_DEBUG_FILES_UPLOAD_EXTRA_ARGS',
  'HTTPS_PROXY',
  'https_proxy',
  'NODE_USE_ENV_PROXY',
  'CURL_CA_BUNDLE',
  'SSL_CERT_FILE',
  'NODE_EXTRA_CA_CERTS',
];

describe('sentry-cli-env.js', () => {
  let tempDir: string;
  let propertiesFile: string;
  let dotenvFile: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sentry-cli-env-test-'));
    propertiesFile = path.join(tempDir, 'sentry.properties');
    dotenvFile = path.join(tempDir, '.env.sentry-build-plugin');
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  /** Writes a Node.js script that prints `version` for `--version`. */
  const writeMockCli = (file: string, version: string): string => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `#!/usr/bin/env node\nconsole.log(${JSON.stringify(version)});\n`);
    return file;
  };

  /** Writes a Node.js preload that makes `process.versions.node` report `version`. */
  const writeNodeVersionPreload = (version: string): string => {
    const preload = path.join(tempDir, `node-${version}.js`);
    fs.writeFileSync(
      preload,
      `Object.defineProperty(process.versions, 'node', { value: ${JSON.stringify(version)} });\n`,
    );
    return preload;
  };

  type RunOptions = { script?: string; nodeArgs?: string[]; cwd?: string };

  // Runs the script with a clean Sentry environment and returns everything it prints.
  const runAll = (env: Record<string, string> = {}, options: RunOptions = {}) => {
    const baseEnv = Object.fromEntries(
      Object.entries({ ...process.env, SENTRY_CLI_EXECUTABLE: '/usr/bin/sentry' }).filter(
        ([key]) => !CLEARED_ENV_KEYS.includes(key),
      ),
    );
    const result = spawnSync(
      process.execPath,
      [...(options.nodeArgs ?? []), options.script ?? SENTRY_CLI_ENV_SCRIPT, propertiesFile, dotenvFile],
      { env: { ...baseEnv, ...env }, cwd: options.cwd ?? tempDir, encoding: 'utf8' },
    );
    expect(result.status).toBe(0);
    const output: Record<string, string> = {};
    for (const line of result.stdout.split('\n').filter(Boolean)) {
      output[line.substring(0, line.indexOf('='))] = line.substring(line.indexOf('=') + 1);
    }
    return { output, stderr: result.stderr };
  };

  // The environment the script prints for the v4 CLI, without the CLI it picked.
  const run = (env: Record<string, string> = {}, options: RunOptions = {}): Record<string, string> => {
    const { SENTRY_CLI_MAJOR: major, ...output } = runAll(env, options).output;
    expect(major).toBe('4');
    delete output.SENTRY_CLI_EXECUTABLE;
    return output;
  };

  it('turns sentry.properties into environment variables', () => {
    fs.writeFileSync(
      propertiesFile,
      [
        '# comment',
        '! comment',
        'defaults.url=https://sentry.example.com/',
        'defaults.org = my-org',
        'defaults.project: my-project',
        'auth.token=sntrys_token',
        'cli.executable=/ignored',
        '',
      ].join('\n'),
    );

    const output = run();

    expect(output).toEqual({
      SENTRY_URL: 'https://sentry.example.com/',
      SENTRY_ORG: 'my-org',
      SENTRY_PROJECT: 'my-project',
      SENTRY_AUTH_TOKEN: 'sntrys_token',
      SENTRY_FORCE_ENV_TOKEN: '1',
    });
  });

  it('prefers the environment over the .env file over sentry.properties', () => {
    fs.writeFileSync(
      propertiesFile,
      'defaults.org=properties-org\ndefaults.project=properties-project\nauth.token=properties-token\n',
    );
    fs.writeFileSync(dotenvFile, 'export SENTRY_PROJECT="dotenv-project"\nSENTRY_AUTH_TOKEN=dotenv-token # comment\n');

    const output = run({ SENTRY_AUTH_TOKEN: 'env-token' });

    expect(output).toEqual({
      SENTRY_ORG: 'properties-org',
      SENTRY_PROJECT: 'dotenv-project',
      SENTRY_FORCE_ENV_TOKEN: '1',
    });
  });

  it('keeps SENTRY_FORCE_ENV_TOKEN when it is set', () => {
    fs.writeFileSync(propertiesFile, 'auth.token=sntrys_token\n');

    const output = run({ SENTRY_FORCE_ENV_TOKEN: '0' });

    expect(output).toEqual({ SENTRY_AUTH_TOKEN: 'sntrys_token' });
  });

  it('prints nothing for missing files and no token', () => {
    const output = run();

    expect(output).toEqual({});
  });

  it('resolves SENTRY_CLI_EXECUTABLE to the CLI of the @sentry/cli package when it is not set', () => {
    const { output } = runAll({ SENTRY_CLI_EXECUTABLE: '' });

    expect(output.SENTRY_CLI_EXECUTABLE).toBe(require.resolve('@sentry/cli/bin/sentry-cli'));
    expect(output.SENTRY_CLI_MAJOR).toBe('3');
    expect(fs.existsSync(output.SENTRY_CLI_EXECUTABLE)).toBe(true);
  });

  it('resolves SENTRY_CLI_EXECUTABLE to the CLI of the sentry package with SENTRY_CLI_V4=1', () => {
    const { output } = runAll({ SENTRY_CLI_EXECUTABLE: '', SENTRY_CLI_V4: '1' });

    expect(output.SENTRY_CLI_EXECUTABLE).toBe(require('sentry').getPath());
    expect(output.SENTRY_CLI_MAJOR).toBe('4');
    expect(fs.existsSync(output.SENTRY_CLI_EXECUTABLE)).toBe(true);
  });

  it('keeps a v4 SENTRY_CLI_EXECUTABLE', () => {
    const cli = writeMockCli(path.join(tempDir, 'sentry'), '4.0.0');
    fs.writeFileSync(propertiesFile, 'defaults.org=my-org\n');

    const { output } = runAll({ SENTRY_CLI_EXECUTABLE: cli });

    expect(output).toEqual({ SENTRY_ORG: 'my-org', SENTRY_CLI_EXECUTABLE: cli, SENTRY_CLI_MAJOR: '4' });
  });

  it('leaves the configuration to a v3 SENTRY_CLI_EXECUTABLE', () => {
    const cli = writeMockCli(path.join(tempDir, 'sentry-cli'), 'sentry-cli 3.8.2');
    fs.writeFileSync(propertiesFile, 'defaults.org=my-org\nauth.token=sntrys_token\n');

    const { output } = runAll({ SENTRY_CLI_EXECUTABLE: cli, SENTRY_CLI_EXTRA_ARGS: '--force-foreground' });

    expect(output).toEqual({ SENTRY_CLI_EXECUTABLE: cli, SENTRY_CLI_MAJOR: '3' });
  });

  describe('without SENTRY_CLI_EXECUTABLE', () => {
    let script: string;
    let v3Cli: string;
    let v4Cli: string;

    // A copy of the script in a package with mock `sentry` and `@sentry/cli` packages.
    beforeEach(() => {
      const packageDir = path.join(tempDir, 'package');
      script = path.join(packageDir, 'scripts', 'sentry-cli-env.js');
      fs.mkdirSync(path.dirname(script), { recursive: true });
      fs.copyFileSync(SENTRY_CLI_ENV_SCRIPT, script);
      v3Cli = writeMockCli(
        path.join(packageDir, 'node_modules', '@sentry', 'cli', 'bin', 'sentry-cli'),
        'sentry-cli 3.8.2',
      );
      v4Cli = path.join(packageDir, 'node_modules', 'sentry', 'bin.cjs');
      writeMockCli(v4Cli, '4.0.0');
      fs.writeFileSync(
        path.join(packageDir, 'node_modules', 'sentry', 'index.js'),
        "exports.getPath = () => require('path').join(__dirname, 'bin.cjs');\n",
      );
    });

    it('uses the @sentry/cli package by default', () => {
      const { output } = runAll({ SENTRY_CLI_EXECUTABLE: '' }, { script });

      expect(output).toEqual({ SENTRY_CLI_EXECUTABLE: v3Cli, SENTRY_CLI_MAJOR: '3' });
    });

    it('uses the @sentry/cli package with SENTRY_CLI_V4=0', () => {
      const { output } = runAll({ SENTRY_CLI_EXECUTABLE: '', SENTRY_CLI_V4: '0' }, { script });

      expect(output).toEqual({ SENTRY_CLI_EXECUTABLE: v3Cli, SENTRY_CLI_MAJOR: '3' });
    });

    it('uses the sentry package with SENTRY_CLI_V4=true in the .env file', () => {
      fs.writeFileSync(dotenvFile, 'SENTRY_CLI_V4=true\n');

      const { output } = runAll({ SENTRY_CLI_EXECUTABLE: '' }, { script });

      expect(output.SENTRY_CLI_EXECUTABLE).toBe(v4Cli);
      expect(output.SENTRY_CLI_MAJOR).toBe('4');
    });

    it('prefers SENTRY_CLI_V4 from the environment over the .env file', () => {
      fs.writeFileSync(dotenvFile, 'SENTRY_CLI_V4=1\n');

      const { output } = runAll({ SENTRY_CLI_EXECUTABLE: '', SENTRY_CLI_V4: '0' }, { script });

      expect(output).toEqual({ SENTRY_CLI_EXECUTABLE: v3Cli, SENTRY_CLI_MAJOR: '3' });
    });

    it('falls back to the sentry package when the @sentry/cli package is not installed', () => {
      fs.rmSync(path.join(path.dirname(v4Cli), '..', '@sentry', 'cli'), { recursive: true });

      const { output } = runAll({ SENTRY_CLI_EXECUTABLE: '' }, { script });

      expect(output.SENTRY_CLI_EXECUTABLE).toBe(v4Cli);
      expect(output.SENTRY_CLI_MAJOR).toBe('4');
    });

    /** Adds the SQLite driver that the v4 CLI needs before Node.js 22.15. */
    const writeSqliteDriver = (): void => {
      const driverDir = path.join(path.dirname(v4Cli), '..', '@sentry', 'cli-sqlite-wasm');
      fs.mkdirSync(driverDir, { recursive: true });
      fs.writeFileSync(
        path.join(driverDir, 'package.json'),
        '{ "name": "@sentry/cli-sqlite-wasm", "main": "index.js" }\n',
      );
      fs.writeFileSync(path.join(driverDir, 'index.js'), '');
    };

    it('uses the sentry package on Node.js 22.15 and later', () => {
      const { output } = runAll(
        { SENTRY_CLI_EXECUTABLE: '', SENTRY_CLI_V4: '1' },
        { script, nodeArgs: ['-r', writeNodeVersionPreload('22.15.0')] },
      );

      expect(output.SENTRY_CLI_EXECUTABLE).toBe(v4Cli);
      expect(output.SENTRY_CLI_MAJOR).toBe('4');
    });

    it('uses the sentry package on Node.js 20 when its SQLite driver is installed', () => {
      writeSqliteDriver();

      const { output } = runAll(
        { SENTRY_CLI_EXECUTABLE: '', SENTRY_CLI_V4: '1' },
        { script, nodeArgs: ['-r', writeNodeVersionPreload('20.0.0')] },
      );

      expect(output.SENTRY_CLI_EXECUTABLE).toBe(v4Cli);
      expect(output.SENTRY_CLI_MAJOR).toBe('4');
    });

    it('falls back to the @sentry/cli package before Node.js 22.15 without the SQLite driver', () => {
      const { output } = runAll(
        { SENTRY_CLI_EXECUTABLE: '', SENTRY_CLI_V4: '1' },
        { script, nodeArgs: ['-r', writeNodeVersionPreload('22.14.0')] },
      );

      expect(output).toEqual({ SENTRY_CLI_EXECUTABLE: v3Cli, SENTRY_CLI_MAJOR: '3' });
    });

    it('falls back to the @sentry/cli package before Node.js 20', () => {
      fs.writeFileSync(propertiesFile, 'auth.token=sntrys_token\n');

      const { output } = runAll(
        { SENTRY_CLI_EXECUTABLE: '', SENTRY_CLI_V4: '1' },
        { script, nodeArgs: ['-r', writeNodeVersionPreload('18.20.0')] },
      );

      expect(output).toEqual({ SENTRY_CLI_EXECUTABLE: v3Cli, SENTRY_CLI_MAJOR: '3' });
    });

    it('falls back to the @sentry/cli package when the sentry package is not installed', () => {
      fs.rmSync(path.dirname(v4Cli), { recursive: true });

      const { output } = runAll({ SENTRY_CLI_EXECUTABLE: '', SENTRY_CLI_V4: '1' }, { script });

      expect(output).toEqual({ SENTRY_CLI_EXECUTABLE: v3Cli, SENTRY_CLI_MAJOR: '3' });
    });
  });

  describe('Sentry CLI v3 flags in the extra args', () => {
    it('translates them for the v4 CLI', () => {
      const { output, stderr } = runAll({
        SENTRY_AUTH_TOKEN: 'env-token',
        SENTRY_URL: 'https://env.example.com/',
        SENTRY_CLI_EXTRA_ARGS:
          '--force-foreground --wait-for 600 --auth-token flag-token --url https://flag.example.com/ --header "X-First: a b" --log-level debug',
        SENTRY_CLI_RN_XCODE_EXTRA_ARGS: "--quiet --allow-failure --header='X-Second: c' --wait-for=30",
        SENTRY_CLI_DEBUG_FILES_UPLOAD_EXTRA_ARGS: '--silent --include-sources',
      });

      expect(output).toEqual({
        SENTRY_CLI_EXTRA_ARGS: '--wait=600 --log-level debug',
        SENTRY_CLI_RN_XCODE_EXTRA_ARGS: '--wait=30',
        SENTRY_CLI_DEBUG_FILES_UPLOAD_EXTRA_ARGS: '--include-sources',
        SENTRY_AUTH_TOKEN: 'flag-token',
        SENTRY_FORCE_ENV_TOKEN: '1',
        SENTRY_URL: 'https://flag.example.com/',
        SENTRY_CUSTOM_HEADERS: 'X-First: a b; X-Second: c',
        SENTRY_ALLOW_FAILURE: 'true',
        SENTRY_CLI_EXECUTABLE: '/usr/bin/sentry',
        SENTRY_CLI_MAJOR: '4',
      });
      expect(stderr).toContain('warning: sentry-cli - --force-foreground, --wait-for, --auth-token, --url, --header');
      expect(stderr).not.toContain('flag-token');
    });

    it('joins the --header flags', () => {
      const output = run({ SENTRY_CLI_EXTRA_ARGS: "--header 'X-First: a' --header 'X-Second: b'" });

      expect(output.SENTRY_CUSTOM_HEADERS).toBe('X-First: a; X-Second: b');
      expect(output.SENTRY_CLI_EXTRA_ARGS).toBe('');
    });

    it('keeps the quoting of the other args', () => {
      const output = run({ SENTRY_CLI_EXTRA_ARGS: '--quiet --log-level info --release "my app@1.0"' });

      expect(output.SENTRY_CLI_EXTRA_ARGS).toBe('--log-level info --release "my app@1.0"');
    });

    it('keeps the shell variables of the other args', () => {
      const output = run({ SENTRY_CLI_EXTRA_ARGS: '--force-foreground --release "$MY_RELEASE" --dist $MY_DIST' });

      expect(output.SENTRY_CLI_EXTRA_ARGS).toBe('--release "$MY_RELEASE" --dist $MY_DIST');
    });

    it('keeps an explicit SENTRY_ALLOW_FAILURE over --allow-failure', () => {
      const { output } = runAll({ SENTRY_ALLOW_FAILURE: 'false', SENTRY_CLI_EXTRA_ARGS: '--allow-failure' });

      expect(output.SENTRY_ALLOW_FAILURE).toBeUndefined();
      expect(output.SENTRY_CLI_EXTRA_ARGS).toBe('');
    });

    it('leaves extra args without them as they are', () => {
      const { output, stderr } = runAll({ SENTRY_CLI_EXTRA_ARGS: '--release "$MY_RELEASE"' });

      expect(output.SENTRY_CLI_EXTRA_ARGS).toBeUndefined();
      expect(stderr).toBe('');
    });
  });

  describe('sentry.properties keys the v4 CLI reads from the environment', () => {
    beforeEach(() => {
      fs.writeFileSync(
        propertiesFile,
        'http.proxy_url=proxy.example.com:3128\nhttp.proxy_username=my user\nhttp.proxy_password=p@ss\nlog.level=debug\n',
      );
    });

    it('turns the proxy settings into HTTPS_PROXY with NODE_USE_ENV_PROXY before Node.js 24.14', () => {
      const output = run({}, { nodeArgs: ['-r', writeNodeVersionPreload('22.12.0')] });

      expect(output).toEqual({
        HTTPS_PROXY: 'http://my%20user:p%40ss@proxy.example.com:3128/',
        NODE_USE_ENV_PROXY: '1',
        SENTRY_LOG_LEVEL: 'debug',
      });
    });

    it('does not set NODE_USE_ENV_PROXY on Node.js 24.14 and later', () => {
      const output = run({}, { nodeArgs: ['-r', writeNodeVersionPreload('24.14.0')] });

      expect(output.HTTPS_PROXY).toBe('http://my%20user:p%40ss@proxy.example.com:3128/');
      expect(output.NODE_USE_ENV_PROXY).toBeUndefined();
    });

    it('keeps HTTPS_PROXY and SENTRY_LOG_LEVEL from the environment', () => {
      const output = run({ HTTPS_PROXY: 'http://env-proxy:8080', SENTRY_LOG_LEVEL: 'warn' });

      expect(output).toEqual({});
    });

    it('passes the CA bundle to Node.js', () => {
      expect(run({ CURL_CA_BUNDLE: '/etc/ca.pem' }).NODE_EXTRA_CA_CERTS).toBe('/etc/ca.pem');
      expect(run({ SSL_CERT_FILE: '/etc/cert.pem' }).NODE_EXTRA_CA_CERTS).toBe('/etc/cert.pem');
      expect(
        run({ SSL_CERT_FILE: '/etc/cert.pem', NODE_EXTRA_CA_CERTS: '/etc/node.pem' }).NODE_EXTRA_CA_CERTS,
      ).toBeUndefined();
    });
  });

  describe('plain .env file', () => {
    let workingDir: string;

    beforeEach(() => {
      workingDir = path.join(tempDir, 'ios');
      fs.mkdirSync(workingDir);
      fs.writeFileSync(propertiesFile, 'defaults.org=properties-org\ndefaults.project=properties-project\n');
      fs.writeFileSync(path.join(tempDir, '.env'), 'SENTRY_ORG=dotenv-org\nOTHER_VARIABLE=other\n');
    });

    it('reads its SENTRY_ variables from the working directory or a parent, over sentry.properties', () => {
      const output = run({}, { cwd: workingDir });

      expect(output).toEqual({ SENTRY_ORG: 'dotenv-org', SENTRY_PROJECT: 'properties-project' });
    });

    it('is not read when another .env file is given', () => {
      fs.writeFileSync(dotenvFile, 'SENTRY_PROJECT=build-plugin-project\n');

      const output = run({}, { cwd: workingDir });

      expect(output).toEqual({ SENTRY_ORG: 'properties-org', SENTRY_PROJECT: 'build-plugin-project' });
    });

    it('is not read with SENTRY_LOAD_DOTENV=0', () => {
      const output = run({ SENTRY_LOAD_DOTENV: '0' }, { cwd: workingDir });

      expect(output.SENTRY_ORG).toBe('properties-org');
    });
  });
});
