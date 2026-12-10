import type { MixedOutput, Module, ReadOnlyGraph } from 'metro';

import * as crypto from 'crypto';

import type { Bundle, MetroSerializer, SerializedBundle, VirtualJSOutput } from './utils';

import {
  appendToPreludeModule,
  createDebugIdSnippet,
  createModuleMetadataSnippet,
  createVirtualJSModule,
  determineDebugIdFromBundleSource,
  isServerEnvironment,
  prependModule,
  stringToUUID,
} from './utils';
import { createDefaultMetroSerializer } from './vendor/metro/utils';

type SourceMap = Record<string, unknown>;

const DEBUG_ID_PLACE_HOLDER = '__debug_id_place_holder__';
const DEBUG_ID_MODULE_PATH = '__debugid__';
const MODULE_METADATA_MODULE_PATH = '__sentry_module_metadata__';

const SOURCE_MAP_COMMENT = '//# sourceMappingURL=';
const DEBUG_ID_COMMENT = '//# debugId=';

/**
 * Adds Sentry Debug ID polyfill module to the bundle.
 */
export function unstableBeforeAssetSerializationDebugIdPlugin({
  premodules,
  debugId,
}: {
  graph: ReadOnlyGraph<MixedOutput>;
  premodules: Module[];
  debugId?: string;
}): Module[] {
  if (!debugId) {
    return premodules;
  }

  const debugIdModuleExists = premodules.findIndex(module => module.path === DEBUG_ID_MODULE_PATH) != -1;
  if (debugIdModuleExists) {
    // oxlint-disable-next-line eslint(no-console)
    console.warn('\n\nDebug ID module found. Skipping Sentry Debug ID module...\n\n');
    return premodules;
  }

  const debugIdModule = createDebugIdModule(debugId);
  return prependModule(premodules, debugIdModule);
}

/**
 * Creates a plugin that adds the Sentry module metadata module to each bundle chunk.
 * `thirdPartyErrorFilterIntegration` uses this metadata to find the frames of the application.
 */
export function unstableBeforeAssetSerializationModuleMetadataPlugin(
  moduleMetadata: Record<string, unknown>,
): (serializationInput: { graph: ReadOnlyGraph<MixedOutput>; premodules: Module[]; debugId?: string }) => Module[] {
  return ({ graph, premodules }) => {
    if (isServerEnvironment(graph)) {
      // A new premodule would shift the server bundle by one line relative to its source map.
      return appendToPreludeModule(premodules, createModuleMetadataSnippet(moduleMetadata)) ?? premodules;
    }
    return addModuleMetadataModule(premodules, moduleMetadata);
  };
}

/**
 * Creates a Metro serializer that adds Debug ID module to the plain bundle.
 * The Debug ID module is a virtual module that provides a debug ID in runtime.
 *
 * If `moduleMetadata` is set, it also adds the Sentry module metadata module, also to development bundles.
 *
 * RAM Bundles do not support custom serializers.
 */
export const createSentryMetroSerializer = (
  customSerializer?: MetroSerializer,
  { moduleMetadata }: { moduleMetadata?: Record<string, unknown> } = {},
): MetroSerializer => {
  const serializer = customSerializer || createDefaultMetroSerializer();
  return async function (entryPoint, originalPreModules, graph, options) {
    const preModules = moduleMetadata
      ? addModuleMetadataModule(originalPreModules, moduleMetadata)
      : originalPreModules;

    if ('hot' in graph.transformOptions ? graph.transformOptions.hot : graph.transformOptions.dev) {
      return serializer(entryPoint, preModules, graph, options);
    }

    const debugIdModuleExists = preModules.findIndex(module => module.path === DEBUG_ID_MODULE_PATH) != -1;
    if (debugIdModuleExists) {
      // oxlint-disable-next-line eslint(no-console)
      console.warn('Debug ID module found. Skipping Sentry Debug ID module...');
      return serializer(entryPoint, preModules, graph, options);
    }

    const debugIdModule = createDebugIdModule(DEBUG_ID_PLACE_HOLDER);
    options.sentryBundleCallback = createSentryBundleCallback(debugIdModule);
    const modifiedPreModules = prependModule(preModules, debugIdModule);

    // Run wrapped serializer
    const serializerResult = await serializer(entryPoint, modifiedPreModules, graph, options);
    const bundle = extractSerializerResult(serializerResult);
    if (!bundle) {
      // The wrapped serializer returned a non-standard output that is not a single
      // `{ code, map }` bundle (for example Expo's static/EAS Update export, which returns an
      // array of serial assets). We can't inject a Sentry Debug ID into such output here, so we
      // return it untouched to avoid crashing the bundler. Debug IDs for these outputs are added
      // by Expo's own serializer.
      // https://github.com/getsentry/sentry-react-native/issues/6650
      return serializerResult;
    }
    const { code: bundleCode, map: bundleMapString } = bundle;

    // Add debug id comment to the bundle
    let debugId = determineDebugIdFromBundleSource(bundleCode);
    if (!debugId) {
      // For lazy-loaded chunks or bundles without the debug ID module,
      // calculate the debug ID from the bundle content.
      // This ensures Metro 0.83.2+ code-split bundles get debug IDs.
      // That needs to be done because when Metro 0.83.2 stopped importing `BabelSourceMapSegment`
      // from `@babel/generator` and defined it locally, it subtly changed the source map output format.
      // https://github.com/facebook/metro/blob/main/packages/metro-source-map/src/source-map.js#L47
      debugId = calculateDebugId(bundleCode);
      // oxlint-disable-next-line eslint(no-console)
      console.log('info ' + `Bundle Debug ID (calculated): ${debugId}`);
    }
    // Only print debug id for command line builds => not hot reload from dev server
    // oxlint-disable-next-line eslint(no-console)
    console.log('info ' + `Bundle Debug ID: ${debugId}`);

    const debugIdComment = `${DEBUG_ID_COMMENT}${debugId}`;
    const indexOfSourceMapComment = bundleCode.lastIndexOf(SOURCE_MAP_COMMENT);
    const bundleCodeWithDebugId =
      indexOfSourceMapComment === -1
        ? // If source map comment is missing lets just add the debug id comment
          `${bundleCode}\n${debugIdComment}`
        : // If source map comment is present lets add the debug id comment before it
          `${bundleCode.substring(0, indexOfSourceMapComment) + debugIdComment}\n${bundleCode.substring(
            indexOfSourceMapComment,
          )}`;

    const bundleMap: SourceMap = JSON.parse(bundleMapString);
    // For now we write both fields until we know what will become the standard - if ever.
    bundleMap['debug_id'] = debugId;
    bundleMap['debugId'] = debugId;

    return {
      code: bundleCodeWithDebugId,
      map: JSON.stringify(bundleMap),
    };
  };
};

/**
 * This function is expected to be called after serializer creates the final bundle object
 * and before the source maps are generated.
 *
 * It injects a debug ID into the bundle and returns the modified bundle.
 *
 * Access it via `options.sentryBundleCallback` in your custom serializer.
 */
function createSentryBundleCallback(debugIdModule: Module<VirtualJSOutput> & { setSource: (code: string) => void }) {
  return (bundle: Bundle) => {
    const debugId = calculateDebugId(bundle.pre, bundle.modules);
    debugIdModule.setSource(injectDebugId(debugIdModule.getSource().toString(), debugId));
    bundle.pre = injectDebugId(bundle.pre, debugId);
    return bundle;
  };
}

/**
 * Normalizes an (already awaited) Metro serializer result into a `{ code, map }` bundle.
 *
 * Returns `null` when the result is not a standard single bundle (for example an array of serial
 * assets produced by Expo's static export), so callers can skip Debug ID injection instead of
 * crashing. We must not use `'map' in result` to detect a bundle: for arrays that is always `true`
 * because of `Array.prototype.map`, which would yield `{ code: undefined }`.
 * https://github.com/getsentry/sentry-react-native/issues/6650
 */
function extractSerializerResult(serializerResult: unknown): SerializedBundle | null {
  if (typeof serializerResult === 'string') {
    return { code: serializerResult, map: '{}' };
  }

  if (
    serializerResult !== null &&
    typeof serializerResult === 'object' &&
    !Array.isArray(serializerResult) &&
    typeof (serializerResult as Partial<SerializedBundle>).code === 'string'
  ) {
    const { code, map } = serializerResult as SerializedBundle;
    return { code, map: typeof map === 'string' ? map : '{}' };
  }

  return null;
}

function addModuleMetadataModule(
  premodules: readonly Module<MixedOutput>[],
  moduleMetadata: Record<string, unknown>,
): Module<MixedOutput>[] {
  if (premodules.some(module => module.path === MODULE_METADATA_MODULE_PATH)) {
    return [...premodules];
  }
  return prependModule(
    premodules,
    createVirtualJSModule(MODULE_METADATA_MODULE_PATH, createModuleMetadataSnippet(moduleMetadata)),
  );
}

function createDebugIdModule(debugId: string): Module<VirtualJSOutput> & { setSource: (code: string) => void } {
  return createVirtualJSModule(DEBUG_ID_MODULE_PATH, createDebugIdSnippet(debugId));
}

function calculateDebugId(bundleCode: string, modules?: Array<[id: number, code: string]>): string {
  const hash = crypto.createHash('md5');
  hash.update(bundleCode);
  if (modules) {
    for (const [, code] of modules) {
      hash.update(code);
    }
  }
  return stringToUUID(hash.digest('hex'));
}

function injectDebugId(code: string, debugId: string): string {
  // Built from the shared DEBUG_ID_PLACE_HOLDER constant (so it can't drift), not user input.
  // oxlint-disable-next-line sdk/no-regexp-constructor
  return code.replace(new RegExp(DEBUG_ID_PLACE_HOLDER, 'g'), debugId);
}
