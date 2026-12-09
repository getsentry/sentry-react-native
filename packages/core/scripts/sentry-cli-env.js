/* oxlint-disable eslint(max-lines) -- shrinks when the v3 compatibility is removed, see #7073 */
/**
 * Picks the Sentry CLI for a native build upload and prints the environment it needs, one `KEY=VALUE` per line.
 *
 * Usage: node sentry-cli-env.js <sentry.properties path> [<.env file path>]
 *
 * It always prints:
 * - `SENTRY_CLI_EXECUTABLE`: `SENTRY_CLI_EXECUTABLE` when set. Otherwise the `@sentry/cli` (v3) CLI, or with
 *   `SENTRY_CLI_V4=1`, in the environment or the `.env` file, the `sentry` (v4) CLI. Each falls back to the other
 *   when it can't run or isn't installed.
 * - `SENTRY_CLI_MAJOR`: `3` when that CLI is v3, otherwise `4`. The build steps keep the v3 arguments for v3.
 *
 * For v4, which no longer reads `sentry.properties`, `SENTRY_PROPERTIES` or `.env` files, it also prints their
 * values as environment variables. Variables that are already set win over the given `.env` file, which wins
 * over a plain `.env`, which wins over `sentry.properties`, the same order the v3 CLI used. Missing files are
 * skipped. It also prints:
 * - `SENTRY_FORCE_ENV_TOKEN=1` when an auth token is set, so the build's token wins over a login stored by
 *   `sentry auth login`, as an explicit token did in v3.
 * - The proxy, log level and CA bundle settings v3 read, in the form v4 reads them.
 * - The `SENTRY_CLI_*_EXTRA_ARGS` variables that have v3-only flags, without them.
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

// TODO(next major): remove the v3 compatibility (`@sentry/cli`, `SENTRY_CLI_MAJOR=3`, the v3 flag translation,
// and the proxy, log level, CA bundle and plain `.env` mapping). See https://github.com/getsentry/sentry-react-native/issues/7073
const V4_MIN_NODE_MAJOR = 20;
// Before Node.js 22.15, which added `node:sqlite`, the v4 CLI needs its optional `@sentry/cli-sqlite-wasm` package.
// Package managers skip it when they install on a newer Node.js, so a build on an older one can't run v4.
const V4_BUILTIN_SQLITE_NODE = [22, 15];

/**
 * Whether the build opted in to the v4 CLI with `SENTRY_CLI_V4=1` (or `true`), set in the environment or in the
 * given `.env` file, such as the `.env.sentry-build-plugin` the Sentry wizard writes.
 */
function wantsV4Cli(dotenvFile) {
  const value = process.env.SENTRY_CLI_V4 ?? readDotenv(dotenvFile).SENTRY_CLI_V4 ?? '';
  return ['1', 'true'].includes(value.trim().toLowerCase());
}

const PROPERTIES_TO_ENV = {
  'auth.token': 'SENTRY_AUTH_TOKEN',
  'defaults.org': 'SENTRY_ORG',
  'defaults.project': 'SENTRY_PROJECT',
  'defaults.url': 'SENTRY_URL',
  'log.level': 'SENTRY_LOG_LEVEL',
};
const EXTRA_ARGS_VARIABLES = [
  'SENTRY_CLI_EXTRA_ARGS',
  'SENTRY_CLI_RN_XCODE_EXTRA_ARGS',
  'SENTRY_CLI_DEBUG_FILES_UPLOAD_EXTRA_ARGS',
];

function readLines(file) {
  if (!file) {
    return [];
  }
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/);
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'EISDIR') {
      return [];
    }
    throw e;
  }
}

/** Reads `key=value` and `key: value` lines; `#` and `!` start a comment line. */
function readProperties(file) {
  const properties = {};
  for (const line of readLines(file)) {
    const match = /^\s*([^#!\s][^=:\s]*)\s*[=:]\s*(.*?)\s*$/.exec(line);
    if (match) {
      properties[match[1]] = match[2];
    }
  }
  return properties;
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

/**
 * The `SENTRY_*` variables of the first `.env` in the working directory or its parents, as v3 loaded them
 * when no other `.env` file was given.
 */
function readPlainDotenv(dotenvFile) {
  if (process.env.SENTRY_LOAD_DOTENV === '0' || (dotenvFile && fs.existsSync(dotenvFile))) {
    return {};
  }
  for (let dir = process.cwd(); ; dir = path.dirname(dir)) {
    const file = path.join(dir, '.env');
    if (fs.existsSync(file)) {
      return Object.fromEntries(Object.entries(readDotenv(file)).filter(([key]) => key.startsWith('SENTRY_')));
    }
    if (path.dirname(dir) === dir) {
      return {};
    }
  }
}

/** `http.proxy_url` with `http.proxy_username` and `http.proxy_password` as one proxy URL. */
function proxyFromProperties(properties) {
  const proxyUrl = properties['http.proxy_url'];
  if (!proxyUrl) {
    return undefined;
  }
  try {
    const url = new URL(proxyUrl.includes('://') ? proxyUrl : `http://${proxyUrl}`);
    if (properties['http.proxy_username']) {
      url.username = encodeURIComponent(properties['http.proxy_username']);
    }
    if (properties['http.proxy_password']) {
      url.password = encodeURIComponent(properties['http.proxy_password']);
    }
    return url.toString();
  } catch (_e) {
    return undefined;
  }
}

function nodeVersion() {
  return process.versions.node.split('.').map(Number);
}

/** The major version that `executable --version` reports, or `undefined` when it can't tell. */
function cliMajorVersion(executable) {
  let firstLine = '';
  try {
    firstLine = fs.readFileSync(executable, 'utf8').slice(0, 200).split('\n')[0];
  } catch (_e) {
    // Not a readable file, such as a command name. Run it directly.
  }
  // The build steps run Node.js scripts with `node`.
  const runWithNode = /node/.test(firstLine) || /\.[cm]?js$/.test(executable);
  const result = runWithNode
    ? spawnSync(process.execPath, [executable, '--version'], { encoding: 'utf8' })
    : spawnSync(executable, ['--version'], { encoding: 'utf8' });
  const match = /(\d+)\.\d+\.\d+/.exec(`${result.stdout || ''}`);
  return match ? Number(match[1]) : undefined;
}

function hasBuiltinSqlite() {
  const [major, minor] = nodeVersion();
  const [minMajor, minMinor] = V4_BUILTIN_SQLITE_NODE;
  return major > minMajor || (major === minMajor && minor >= minMinor);
}

/** The `sentry` (v4) CLI, unless this Node.js version can't run it or it isn't installed. */
function resolveV4Cli() {
  if (nodeVersion()[0] < V4_MIN_NODE_MAJOR) {
    return undefined;
  }
  try {
    const executable = require('sentry').getPath();
    if (!hasBuiltinSqlite()) {
      // Throws when the package is missing. The CLI loads it from its own location.
      require.resolve('@sentry/cli-sqlite-wasm', { paths: [path.dirname(executable)] });
    }
    return executable;
  } catch (_e) {
    return undefined;
  }
}

function resolveV3Cli() {
  try {
    return require.resolve('@sentry/cli/bin/sentry-cli');
  } catch (_e) {
    return undefined;
  }
}

/**
 * Splits arguments like a POSIX shell: whitespace separates words, and quotes and backslashes keep characters
 * together. Each word keeps its original text in `raw`, so the build shell can still expand it.
 */
function splitArgs(value) {
  const args = [];
  let word;
  let start;
  const end = i => {
    if (word !== undefined) {
      args.push({ value: word, raw: value.slice(start, i) });
      word = undefined;
    }
  };
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (/\s/.test(char)) {
      end(i);
      continue;
    }
    if (word === undefined) {
      start = i;
    }
    if (char === "'") {
      const close = value.indexOf("'", i + 1);
      word = (word ?? '') + value.slice(i + 1, close === -1 ? value.length : close);
      i = close === -1 ? value.length : close;
    } else if (char === '"') {
      word = word ?? '';
      for (i++; i < value.length && value[i] !== '"'; i++) {
        word += value[i] === '\\' && /["\\$`]/.test(value[i + 1] ?? '') ? value[++i] : value[i];
      }
    } else {
      word = (word ?? '') + (char === '\\' && i + 1 < value.length ? value[++i] : char);
    }
  }
  end(value.length);
  return args;
}

function quoteArg(arg) {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`;
}

/**
 * Removes the v3-only flags from `args` and returns the original text of the other args. `--wait-for N` becomes
 * `--wait=N`, and `--allow-failure`, `--auth-token`, `--url` and `--header` become environment variables.
 */
function translateV3Args(args, env, removed, headers) {
  const kept = [];
  for (let i = 0; i < args.length; i++) {
    const [flag, inlineValue] = args[i].value.startsWith('--') ? args[i].value.split(/=(.*)/s) : [args[i].value];
    const takeValue = () => (inlineValue !== undefined ? inlineValue : (args[++i]?.value ?? ''));
    switch (flag) {
      case '--force-foreground':
      case '--quiet':
      case '--silent':
        removed.add(flag);
        break;
      case '--allow-failure':
        // The Xcode scripts keep the build going on a failed upload with SENTRY_ALLOW_FAILURE.
        if (process.env.SENTRY_ALLOW_FAILURE === undefined) {
          env.SENTRY_ALLOW_FAILURE = 'true';
        }
        removed.add(flag);
        break;
      case '--wait-for':
        kept.push(`--wait=${quoteArg(takeValue())}`);
        removed.add(flag);
        break;
      case '--auth-token':
        env.SENTRY_AUTH_TOKEN = takeValue();
        env.SENTRY_FORCE_ENV_TOKEN = '1';
        removed.add(flag);
        break;
      case '--url':
        env.SENTRY_URL = takeValue();
        removed.add(flag);
        break;
      case '--header':
        headers.push(takeValue());
        removed.add(flag);
        break;
      default:
        kept.push(args[i].raw);
    }
  }
  return kept;
}

/** The `sentry.properties` and `.env` values of the variables that aren't set. */
function fileEnvironment(properties, dotenvFile) {
  const fromProperties = {};
  for (const [key, variable] of Object.entries(PROPERTIES_TO_ENV)) {
    if (properties[key]) {
      fromProperties[variable] = properties[key];
    }
  }
  const fromFiles = { ...fromProperties, ...readPlainDotenv(dotenvFile), ...readDotenv(dotenvFile) };
  const env = {};
  for (const [key, value] of Object.entries(fromFiles)) {
    if (process.env[key] === undefined && value !== '') {
      env[key] = value;
    }
  }
  return env;
}

/** The proxy and CA bundle settings that v3 read, in the variables Node.js reads. */
function networkEnvironment(properties) {
  const env = {};
  const proxy = proxyFromProperties(properties);
  if (proxy && !process.env.HTTPS_PROXY && !process.env.https_proxy) {
    env.HTTPS_PROXY = proxy;
    const [major, minor] = nodeVersion();
    // Node.js before 24.14 applies HTTPS_PROXY to `fetch` only with NODE_USE_ENV_PROXY.
    if ((major < 24 || (major === 24 && minor < 14)) && process.env.NODE_USE_ENV_PROXY === undefined) {
      env.NODE_USE_ENV_PROXY = '1';
    }
  }
  const caBundle = process.env.CURL_CA_BUNDLE || process.env.SSL_CERT_FILE;
  if (caBundle && process.env.NODE_EXTRA_CA_CERTS === undefined) {
    env.NODE_EXTRA_CA_CERTS = caBundle;
  }
  return env;
}

/** The extra args variables that have v3 flags, without them, and the variables those flags become. */
function extraArgsEnvironment() {
  const env = {};
  const removed = new Set();
  const headers = [];
  for (const variable of EXTRA_ARGS_VARIABLES) {
    const args = splitArgs(process.env[variable] || '');
    const found = new Set();
    const kept = translateV3Args(args, env, found, headers);
    found.forEach(flag => removed.add(flag));
    // Rewrite only the variables with v3 flags. The kept args keep their original text, so the build step's shell
    // still expands them as before.
    if (found.size > 0) {
      env[variable] = kept.join(' ');
    }
  }
  if (headers.length > 0) {
    env.SENTRY_CUSTOM_HEADERS = headers.join('; ');
  }
  if (removed.size > 0) {
    const many = removed.size > 1;
    process.stderr.write(
      `warning: sentry-cli - ${[...removed].join(', ')} ${many ? 'are Sentry CLI v3 flags' : 'is a Sentry CLI v3 flag'}, ` +
        `translated for the Sentry CLI v4. Remove ${many ? 'them' : 'it'} from SENTRY_CLI_*_EXTRA_ARGS, ` +
        'see https://cli.sentry.dev/migrating-from-v3/\n',
    );
  }
  return env;
}

function v4Environment(propertiesFile, dotenvFile) {
  const properties = readProperties(propertiesFile);
  // The v3 flags win over the files, as they did in v3.
  const env = {
    ...fileEnvironment(properties, dotenvFile),
    ...networkEnvironment(properties),
    ...extraArgsEnvironment(),
  };
  if ((process.env.SENTRY_AUTH_TOKEN || env.SENTRY_AUTH_TOKEN) && process.env.SENTRY_FORCE_ENV_TOKEN === undefined) {
    env.SENTRY_FORCE_ENV_TOKEN = '1';
  }
  return env;
}

const [propertiesFile, dotenvFile] = process.argv.slice(2);
const override = process.env.SENTRY_CLI_EXECUTABLE;
let output;
if (override) {
  const major = cliMajorVersion(override);
  output =
    major !== undefined && major < 4
      ? { SENTRY_CLI_EXECUTABLE: override, SENTRY_CLI_MAJOR: '3' }
      : { ...v4Environment(propertiesFile, dotenvFile), SENTRY_CLI_EXECUTABLE: override, SENTRY_CLI_MAJOR: '4' };
} else {
  // v3 by default. v4 only with SENTRY_CLI_V4=1, because it doesn't read some v3 settings and flags.
  const v3Cli = resolveV3Cli();
  const v4Cli = resolveV4Cli();
  output =
    v4Cli && (wantsV4Cli(dotenvFile) || !v3Cli)
      ? { ...v4Environment(propertiesFile, dotenvFile), SENTRY_CLI_EXECUTABLE: v4Cli, SENTRY_CLI_MAJOR: '4' }
      : { SENTRY_CLI_EXECUTABLE: v3Cli || '', SENTRY_CLI_MAJOR: '3' };
}

for (const [key, value] of Object.entries(output)) {
  // One variable per line: a value with a line break can't be passed this way.
  if (!/[\r\n]/.test(value)) {
    process.stdout.write(`${key}=${value}\n`);
  }
}
