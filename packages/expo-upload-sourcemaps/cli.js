#!/usr/bin/env node
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const process = require('process');

const SENTRY_URL = 'SENTRY_URL';
const SENTRY_ORG = 'SENTRY_ORG';
const SENTRY_PROJECT = 'SENTRY_PROJECT';
const SENTRY_AUTH_TOKEN = 'SENTRY_AUTH_TOKEN';
const SENTRY_CLI_EXECUTABLE = 'SENTRY_CLI_EXECUTABLE';
const SENTRY_CLI_V4 = 'SENTRY_CLI_V4';

function getEnvVar(varname) {
  return process.env[varname];
}

// TODO(next major): remove the Sentry CLI v3 (`@sentry/cli`) fallback and `uploadWithSentryCliV3`.
// See https://github.com/getsentry/sentry-react-native/issues/7073
const SENTRY_CLI_V4_MIN_NODE_MAJOR = 20;
const SENTRY_CLI_V4_BUILTIN_SQLITE_NODE = [22, 15];

function hasBuiltinSqlite() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  const [minMajor, minMinor] = SENTRY_CLI_V4_BUILTIN_SQLITE_NODE;
  return major > minMajor || (major === minMajor && minor >= minMinor);
}

/** The major version that `executable --version` reports, or `undefined` when it can't tell. */
function getSentryCliMajorVersion(executable) {
  const result = spawnSync(executable, ['--version'], { encoding: 'utf8' });
  const match = /(\d+)\.\d+\.\d+/.exec(`${result.stdout || ''}`);
  return match ? Number(match[1]) : undefined;
}

function resolveFromThisPackage(request) {
  try {
    return require.resolve(request, { paths: [require.resolve('@sentry/expo-upload-sourcemaps/package.json')] });
  } catch (_error) {
    return require.resolve(request);
  }
}

/** Whether the build opted in to the v4 CLI with `SENTRY_CLI_V4=1` (or `true`). */
function wantsSentryCliV4() {
  return ['1', 'true'].includes((getEnvVar(SENTRY_CLI_V4) || '').trim().toLowerCase());
}

/** The `sentry` (v4) package's CLI. Throws when this Node.js can't run it or it isn't installed. */
function resolveSentryCliV4() {
  if (Number(process.versions.node.split('.')[0]) < SENTRY_CLI_V4_MIN_NODE_MAJOR) {
    throw new Error(`The sentry (v4) CLI needs Node.js ${SENTRY_CLI_V4_MIN_NODE_MAJOR} or later.`);
  }
  const executable = require(resolveFromThisPackage('sentry')).getPath();
  if (!hasBuiltinSqlite()) {
    // Before Node.js 22.15, which added `node:sqlite`, v4 needs its optional `@sentry/cli-sqlite-wasm`
    // package. Package managers skip it when they install on a newer Node.js. The CLI loads it from its
    // own location, so this throws when v4 can't run here.
    require.resolve('@sentry/cli-sqlite-wasm', { paths: [path.dirname(executable)] });
  }
  return { command: [process.execPath, executable], major: 4 };
}

/** The `@sentry/cli` (v3) package's CLI. Throws when it isn't installed. */
function resolveSentryCliV3() {
  return { command: [resolveFromThisPackage('@sentry/cli/bin/sentry-cli')], major: 3 };
}

/**
 * Returns the command that runs the Sentry CLI and its major version: the configured executable, the
 * `@sentry/cli` (v3) package's CLI, or with `SENTRY_CLI_V4=1` `node` with the `sentry` (v4) package's CLI. Each
 * falls back to the other when it can't run or isn't installed.
 */
function resolveSentryCli() {
  const configuredExecutable = getEnvVar(SENTRY_CLI_EXECUTABLE);
  if (configuredExecutable) {
    const major = getSentryCliMajorVersion(configuredExecutable);
    return { command: [configuredExecutable], major: major !== undefined && major < 4 ? 3 : 4 };
  }

  // v3 by default. v4 only with SENTRY_CLI_V4=1, because it doesn't read some v3 settings and flags.
  const candidates = wantsSentryCliV4()
    ? [
        ['sentry', resolveSentryCliV4],
        ['@sentry/cli', resolveSentryCliV3],
      ]
    : [
        ['@sentry/cli', resolveSentryCliV3],
        ['sentry', resolveSentryCliV4],
      ];
  const errors = [];
  for (const [packageName, resolve] of candidates) {
    try {
      return resolve();
    } catch (error) {
      errors.push([packageName, error]);
    }
  }
  console.error(`Could not resolve the Sentry CLI. Set ${SENTRY_CLI_EXECUTABLE} to the sentry executable path.`);
  for (const [packageName, error] of errors) {
    console.error(`Resolving the ${packageName} package failed:`, error);
  }
  process.exit(1);
}

function readAndPrintJSONFile(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`The file "${filePath}" does not exist.`);
  }
  try {
    const data = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(data);
  } catch (err) {
    console.error('Error reading or parsing JSON file:', err);
    throw err;
  }
}

function writeJSONFile(filePath, object) {
  const updatedJsonString = JSON.stringify(object, null, 2);
  fs.writeFileSync(filePath, updatedJsonString, 'utf8');
}

function isAsset(filename) {
  return filename.endsWith('.map') || filename.endsWith('.js') || filename.endsWith('.hbc');
}

function getAssetPathsSync(directory) {
  const files = [];
  const items = fs.readdirSync(directory, { withFileTypes: true });

  for (const item of items) {
    const fullPath = path.join(directory, item.name);
    if (item.isDirectory()) {
      files.push(...getAssetPathsSync(fullPath));
    } else if (item.isFile() && isAsset(item.name)) {
      files.push(fullPath);
    }
  }
  return files;
}

function groupAssets(assetPaths) {
  const groups = {};
  for (const assetPath of assetPaths) {
    const parsedPath = path.parse(assetPath);
    const extname = parsedPath.ext;
    const assetGroupName = extname === '.map' ? path.join(parsedPath.dir, parsedPath.name) : path.format(parsedPath);
    if (!groups[assetGroupName]) {
      groups[assetGroupName] = [assetPath];
    } else {
      groups[assetGroupName].push(assetPath);
    }
  }
  return groups;
}

/** Sentry CLI v3 reads its path arguments as glob patterns, so match the glob characters literally. */
function escapeGlob(filePath) {
  return filePath.replace(/[[\]*?]/g, character => `[${character}]`);
}

/** Uploads each bundle and source map pair with Sentry CLI v3, which takes the files, not a directory. */
function uploadWithSentryCliV3(sentryCliBin, outputDir, env) {
  const files = getAssetPathsSync(outputDir);
  const groupedAssets = groupAssets(files);

  const totalAssets = Object.keys(groupedAssets).length;
  let numAssetsUploaded = 0;
  for (const [assetGroupName, assets] of Object.entries(groupedAssets)) {
    const sourceMapPath = assets.find(asset => asset.endsWith('.map'));
    if (sourceMapPath) {
      const sourceMap = readAndPrintJSONFile(sourceMapPath);
      if (sourceMap.debugId) {
        sourceMap.debug_id = sourceMap.debugId;
      }
      writeJSONFile(sourceMapPath, sourceMap);
      console.log(`⬆️ Uploading ${assetGroupName} bundle and sourcemap...`);
    } else {
      console.log(`❓ Sourcemap for ${assetGroupName} not found, skipping...`);
      continue;
    }

    const isHermes = assets.find(asset => asset.endsWith('.hbc'));

    // Build arguments array for spawnSync (no shell interpretation needed)
    const args = ['sourcemaps', 'upload'];
    if (isHermes) {
      args.push('--debug-id-reference');
    }
    args.push(...assets.map(escapeGlob));

    const result = spawnSync(sentryCliBin, args, { env, stdio: 'inherit' });

    if (result.error) {
      console.error('Failed to upload sourcemaps:', result.error);
      process.exit(1);
    }
    if (result.status !== 0) {
      if (result.signal) {
        console.error(`sentry-cli was terminated by signal ${result.signal}`);
      } else {
        console.error(`sentry-cli exited with status ${result.status}`);
      }
      process.exit(result.status || 1);
    }
    numAssetsUploaded++;
  }

  if (numAssetsUploaded === totalAssets) {
    console.log('✅ Uploaded bundles and sourcemaps to Sentry successfully.');
  } else {
    console.warn(
      `⚠️  Uploaded ${numAssetsUploaded} of ${totalAssets} bundles and sourcemaps. ${numAssetsUploaded === 0 ? 'Ensure you are running `expo export` with the `--source-maps` flag.' : ''
      }`,
    );
  }
}

function getSentryPluginPropertiesFromExpoConfig() {
  try {
    let expoPkgJson;
    try {
      expoPkgJson = require.resolve('expo/package.json');
    } catch {
      expoPkgJson = require.resolve('expo/package.json', { paths: [process.cwd()] });
    }
    const expoPkg = JSON.parse(fs.readFileSync(expoPkgJson, 'utf8'));
    const expoCli = path.resolve(path.dirname(expoPkgJson), expoPkg.bin.expo);
    const result = spawnSync(process.execPath, [expoCli, 'config', '--json'], { encoding: 'utf8' });
    if (result.error || result.status !== 0) {
      throw result.error || new Error(`expo config exited with status ${result.status}`);
    }
    const config = JSON.parse(result.stdout);
    const plugins = config.plugins || [];
    const sentryPlugin = plugins.find(plugin => {
      if (!Array.isArray(plugin) || plugin.length < 2) {
        return false;
      }
      const [pluginName] = plugin;
      // Both '@sentry/react-native' and '@sentry/react-native/expo' are valid
      // plugin paths in the Expo config; Expo resolves them the same way.
      return pluginName === '@sentry/react-native/expo' || pluginName === '@sentry/react-native';
    });

    if (sentryPlugin) {
      const [, pluginConfig] = sentryPlugin;
      return pluginConfig;
    }

    // When withSentry is used programmatically in app.config.ts, the plugin
    // doesn't appear in the plugins array. Check config._internal where the
    // plugin stashes build-time properties as a fallback.
    if (config._internal?.sentryBuildProperties) {
      return config._internal.sentryBuildProperties;
    }

    return null;
  } catch (error) {
    console.error('Error fetching expo config:', error);
    return null;
  }
}

function getSentryPropertiesFromFile() {
  const candidates = [
    path.join(projectRoot, 'android', 'sentry.properties'),
    path.join(projectRoot, 'ios', 'sentry.properties'),
  ];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) {
      continue;
    }
    try {
      const content = fs.readFileSync(candidate, 'utf8');
      const props = {};
      for (const line of content.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) {
          continue;
        }
        const eqIndex = trimmed.indexOf('=');
        if (eqIndex === -1) {
          continue;
        }
        const key = trimmed.substring(0, eqIndex).trim();
        const value = trimmed.substring(eqIndex + 1).trim();
        if (key === 'defaults.org') {
          props.organization = value;
        } else if (key === 'defaults.project') {
          props.project = value;
        } else if (key === 'defaults.url') {
          props.url = value;
        }
      }
      if (props.organization || props.project) {
        console.log(`Found sentry properties in ${candidate}`);
        return props;
      }
    } catch (_e) {
      // continue to next candidate
    }
  }
  return null;
}

function loadDotenv(dotenvPath) {
  try {
    const dotenvFile = fs.readFileSync(dotenvPath, 'utf-8');
    // NOTE: Do not use the dotenv.config API directly to read the dotenv file! For some ungodly reason, it falls back to reading `${process.cwd()}/.env` which is absolutely not what we want.
    // dotenv is dependency of @expo/env, so we can just require it here
    const dotenvResult = require('dotenv').parse(dotenvFile);

    Object.assign(process.env, dotenvResult);
  } catch (error) {
    if (error.code === 'ENOENT') {
      // noop if file does not exist
    } else {
      console.warn('⚠️ Failed to load environment variables using dotenv.');
      console.warn(error);
    }
  }
}

process.env.NODE_ENV = process.env.NODE_ENV || 'development'; // Ensures precedence .env.development > .env (the same as @expo/cli)
const projectRoot = '.'; // Assume script is run from the project root
try {
  require('@expo/env').load(projectRoot);
} catch (error) {
  console.warn('⚠️ Failed to load environment variables using @expo/env.');
  console.warn(error);
}

const sentryBuildPluginPath = path.join(projectRoot, '.env.sentry-build-plugin');
if (fs.existsSync(sentryBuildPluginPath)) {
  loadDotenv(sentryBuildPluginPath);
}

let sentryOrg = getEnvVar(SENTRY_ORG);
let sentryUrl = getEnvVar(SENTRY_URL);
let sentryProject = getEnvVar(SENTRY_PROJECT);
let authToken = getEnvVar(SENTRY_AUTH_TOKEN);
const sentryCli = resolveSentryCli();

if (!sentryOrg || !sentryProject || !sentryUrl) {
  console.log('🐕 Fetching from expo config...');
  let pluginConfig = getSentryPluginPropertiesFromExpoConfig();
  if (!pluginConfig) {
    console.log('Could not fetch from expo config, trying sentry.properties files...');
    pluginConfig = getSentryPropertiesFromFile();
  }
  if (!pluginConfig) {
    console.error(
      "Could not resolve Sentry configuration. Set SENTRY_ORG, SENTRY_PROJECT, and SENTRY_URL environment variables, " +
      "or ensure '@sentry/react-native/expo' is in your plugins array in app.json/app.config.ts."
    );
    process.exit(1);
  }

  if (!sentryOrg) {
    if (!pluginConfig.organization) {
      console.error(
        `Could not resolve sentry org, set it in the environment variable ${SENTRY_ORG} or in the '@sentry/react-native' plugin properties in your expo config.`,
      );
      process.exit(1);
    }

    sentryOrg = pluginConfig.organization;
    console.log(`${SENTRY_ORG} resolved to ${sentryOrg} from expo config.`);
  }

  if (!sentryProject) {
    if (!pluginConfig.project) {
      console.error(
        `Could not resolve sentry project, set it in the environment variable ${SENTRY_PROJECT} or in the '@sentry/react-native' plugin properties in your expo config.`,
      );
      process.exit(1);
    }

    sentryProject = pluginConfig.project;
    console.log(`${SENTRY_PROJECT} resolved to ${sentryProject} from expo config.`);
  }
  if (!sentryUrl) {
    if (pluginConfig.url) {
      sentryUrl = pluginConfig.url;
      console.log(`${SENTRY_URL} resolved to ${sentryUrl} from expo config.`);
    }
    else {
      sentryUrl = 'https://sentry.io/';
      console.log(
        `Since it wasn't specified in the Expo config or environment variable, ${SENTRY_URL} now points to ${sentryUrl}.`
      );
    }
  }
}

if (!authToken) {
  console.error(`${SENTRY_AUTH_TOKEN} environment variable must be set.`);
  process.exit(1);
}

const outputDir = process.argv[2];
if (!outputDir) {
  console.error('Provide the directory with your bundles and sourcemaps as the first argument.');
  console.error('Example: npx @sentry/expo-upload-sourcemaps dist');
  process.exit(1);
}
if (!fs.existsSync(outputDir)) {
  console.error(`The directory "${outputDir}" does not exist.`);
  process.exit(1);
}

if (sentryCli.major === 3) {
  uploadWithSentryCliV3(sentryCli.command[0], outputDir, {
    ...process.env,
    [SENTRY_PROJECT]: sentryProject,
    [SENTRY_ORG]: sentryOrg,
    [SENTRY_URL]: sentryUrl,
  });
  process.exit(0);
}

// The bundles carry debug IDs from the Metro plugin, so upload them as they are (`--no-rewrite`):
// Hermes bytecode (.hbc) can't take an injected snippet. The CLI reads the debug ID from the sourcemap.
const [command, ...commandArgs] = sentryCli.command;
const args = [
  ...commandArgs,
  'sourcemap',
  'upload',
  outputDir,
  '--ext',
  '.js,.hbc',
  '--no-rewrite',
  // Like an export without source maps, an output with no bundle and sourcemap pairs only warns.
  '--allow-empty',
  // In CI, the Sentry CLI waits for Sentry to process the upload. Don't wait.
  '--no-wait',
];

const result = spawnSync(command, args, {
  env: {
    ...process.env,
    [SENTRY_PROJECT]: sentryProject,
    [SENTRY_ORG]: sentryOrg,
    [SENTRY_URL]: sentryUrl,
    // Let the token win over a login stored by `sentry auth login`, as it did with sentry-cli v3.
    SENTRY_FORCE_ENV_TOKEN: process.env.SENTRY_FORCE_ENV_TOKEN || '1',
  },
  stdio: 'inherit',
});

if (result.error) {
  console.error('Failed to upload sourcemaps:', result.error);
  process.exit(1);
}
if (result.status !== 0) {
  if (result.signal) {
    console.error(`sentry was terminated by signal ${result.signal}`);
  } else {
    console.error(`sentry exited with status ${result.status}`);
  }
  process.exit(result.status || 1);
}
console.log('✅ Uploaded bundles and sourcemaps to Sentry successfully.');
