/**
 * Prints the environment the Sentry CLI needs for a native build upload, one `KEY=VALUE` per line.
 *
 * Usage: node sentry-cli-env.js <sentry.properties path> [<.env file path>]
 *
 * The Sentry CLI (v4) no longer reads `sentry.properties`, `SENTRY_PROPERTIES` or `.env` files,
 * so the Xcode and Gradle build steps turn them into environment variables with this script.
 * Variables that are already set win over the `.env` file, which wins over `sentry.properties`,
 * the same order the v3 CLI used. Missing files are skipped.
 *
 * It also prints:
 * - `SENTRY_FORCE_ENV_TOKEN=1` when an auth token is set, so the build's token wins over a login
 *   stored by `sentry auth login`, as an explicit token did in v3.
 * - `SENTRY_CLI_EXECUTABLE`, the `sentry` CLI that `@sentry/react-native` depends on, when it is not set.
 */
const fs = require('fs');

const PROPERTIES_TO_ENV = {
  'auth.token': 'SENTRY_AUTH_TOKEN',
  'defaults.org': 'SENTRY_ORG',
  'defaults.project': 'SENTRY_PROJECT',
  'defaults.url': 'SENTRY_URL',
};

function readLines(file) {
  if (!file) {
    return [];
  }
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/);
  } catch (e) {
    if (e.code === 'ENOENT') {
      return [];
    }
    throw e;
  }
}

/** Reads `key=value` and `key: value` lines; `#` and `!` start a comment line. */
function readProperties(file) {
  const env = {};
  for (const line of readLines(file)) {
    const match = /^\s*([^#!\s][^=:\s]*)\s*[=:]\s*(.*?)\s*$/.exec(line);
    if (match && PROPERTIES_TO_ENV[match[1]]) {
      env[PROPERTIES_TO_ENV[match[1]]] = match[2];
    }
  }
  return env;
}

/** Reads `[export ]KEY=value` lines, unquoting single- or double-quoted values. */
function readDotenv(file) {
  const env = {};
  for (const line of readLines(file)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match) {
      continue;
    }
    let value = match[2];
    const quoted = /^(['"])(.*)\1$/.exec(value);
    if (quoted) {
      value = quoted[2];
    } else {
      value = value.replace(/\s+#.*$/, '');
    }
    env[match[1]] = value;
  }
  return env;
}

function resolveCliExecutable() {
  try {
    return require('sentry').getPath();
  } catch (_e) {
    return undefined;
  }
}

const [propertiesFile, dotenvFile] = process.argv.slice(2);
const fromFiles = { ...readProperties(propertiesFile), ...readDotenv(dotenvFile) };
const output = {};
for (const [key, value] of Object.entries(fromFiles)) {
  if (process.env[key] === undefined && value !== '') {
    output[key] = value;
  }
}

if ((process.env.SENTRY_AUTH_TOKEN || output.SENTRY_AUTH_TOKEN) && process.env.SENTRY_FORCE_ENV_TOKEN === undefined) {
  output.SENTRY_FORCE_ENV_TOKEN = '1';
}

if (!process.env.SENTRY_CLI_EXECUTABLE && !output.SENTRY_CLI_EXECUTABLE) {
  const executable = resolveCliExecutable();
  if (executable) {
    output.SENTRY_CLI_EXECUTABLE = executable;
  }
}

for (const [key, value] of Object.entries(output)) {
  // One variable per line: a value with a line break can't be passed this way.
  if (!/[\r\n]/.test(value)) {
    process.stdout.write(`${key}=${value}\n`);
  }
}
