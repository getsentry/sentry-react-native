import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const SENTRY_CLI_ENV_SCRIPT = path.resolve(__dirname, '../../scripts/sentry-cli-env.js');

const SENTRY_ENV_KEYS = ['SENTRY_AUTH_TOKEN', 'SENTRY_ORG', 'SENTRY_PROJECT', 'SENTRY_URL', 'SENTRY_FORCE_ENV_TOKEN'];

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

  // Runs the script with a clean Sentry environment and returns the variables it prints.
  const run = (env: Record<string, string> = {}): Record<string, string> => {
    const baseEnv = Object.fromEntries(
      Object.entries({ ...process.env, SENTRY_CLI_EXECUTABLE: '/usr/bin/sentry' }).filter(
        ([key]) => !SENTRY_ENV_KEYS.includes(key),
      ),
    );
    const result = spawnSync(process.execPath, [SENTRY_CLI_ENV_SCRIPT, propertiesFile, dotenvFile], {
      env: { ...baseEnv, ...env },
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    const output: Record<string, string> = {};
    for (const line of result.stdout.split('\n').filter(Boolean)) {
      output[line.substring(0, line.indexOf('='))] = line.substring(line.indexOf('=') + 1);
    }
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

  it('resolves SENTRY_CLI_EXECUTABLE to the CLI of the sentry package when it is not set', () => {
    const output = run({ SENTRY_CLI_EXECUTABLE: '' });

    expect(output.SENTRY_CLI_EXECUTABLE).toBe(require('sentry').getPath());
    expect(fs.existsSync(output.SENTRY_CLI_EXECUTABLE)).toBe(true);
  });
});
