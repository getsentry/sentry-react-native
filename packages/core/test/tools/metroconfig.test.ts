import type { getDefaultConfig } from 'expo/metro-config';
import type { MetroConfig } from 'metro';

import * as fs from 'fs';
import * as path from 'path';
import * as process from 'process';

import type { SentryExpoConfigOptions } from '../../src/js/tools/metroconfig';

import {
  getSentryExpoConfig,
  withSentryBabelTransformer,
  withSentryExcludeServerOnlyResolver,
  withSentryFeedbackResolver,
  withSentryFramesCollapsed,
  withSentryConfig,
  withSentryResolver,
  withSentryWebViewResolver,
} from '../../src/js/tools/metroconfig';
import {
  SENTRY_BABEL_TRANSFORMER_OPTIONS,
  SENTRY_DEFAULT_BABEL_TRANSFORMER_PATH,
} from '../../src/js/tools/sentryBabelTransformerUtils';

type MetroFrame = Parameters<Required<Required<MetroConfig>['symbolicator']>['customizeFrame']>[0];

describe('metroconfig', () => {
  beforeEach(() => {
    jest.clearAllMocks();

    // oxlint-disable-next-line typescript-eslint(no-dynamic-delete)
    delete process.env[SENTRY_BABEL_TRANSFORMER_OPTIONS];
    // oxlint-disable-next-line typescript-eslint(no-dynamic-delete)
    delete process.env[SENTRY_DEFAULT_BABEL_TRANSFORMER_PATH];
  });

  test('getSentryExpoConfig keeps compatible interface with Expos getDefaultConfig', () => {
    const acceptsExpoDefaultConfigFactory = (_factory: typeof getDefaultConfig): void => {
      expect(true).toBe(true);
    };
    acceptsExpoDefaultConfigFactory(getSentryExpoConfig);
  });

  describe('SentryExpoConfigOptions.getDefaultConfig type compatibility', () => {
    const checkCompatibility = (_options: SentryExpoConfigOptions): void => {
      expect(true).toBe(true);
    };

    test('accepts a getDefaultConfig with the new flexible Record<string, unknown> signature (Expo SDK 54 format)', () => {
      // Expo SDK 54 Metro type definitions diverged from the metro package.
      // The fix allows passing a getDefaultConfig with flexible types rather than
      // the exact MetroConfig return type, accommodating different Metro versions.
      const newFormatGetDefaultConfig = (
        _projectRoot: string,
        _options?: Record<string, unknown>,
      ): Record<string, unknown> => ({});

      checkCompatibility({ getDefaultConfig: newFormatGetDefaultConfig });
    });

    test('accepts a getDefaultConfig wrapping expo/metro-config (old usage pattern)', () => {
      // Old usage pattern: users wrapping expo/metro-config's getDefaultConfig to
      // add custom transformer or resolver config (e.g. react-native-svg-transformer).
      // Record<string, unknown> options are compatible with DefaultConfigOptions,
      // and the spread object return type is compatible with Record<string, unknown>.
      const expoGetDefaultConfigMock: typeof getDefaultConfig = jest.fn().mockReturnValue({});

      const oldPatternGetDefaultConfig = (projectRoot: string, options?: Record<string, unknown>) => {
        // Record<string, unknown> is compatible with DefaultConfigOptions (all optional fields)
        const config = expoGetDefaultConfigMock(projectRoot, options as Parameters<typeof getDefaultConfig>[1]);
        return {
          ...config,
          transformer: {
            ...config.transformer,
          },
        };
      };

      checkCompatibility({ getDefaultConfig: oldPatternGetDefaultConfig });
    });
  });

  describe('module metadata', () => {
    const getPlugins = (options: Parameters<typeof getSentryExpoConfig>[1]) => {
      const getDefaultConfig = jest.fn().mockReturnValue({});
      getSentryExpoConfig('/project/root', { ...options, injectReleaseForWeb: false, getDefaultConfig });
      return getDefaultConfig.mock.calls[0][1].unstable_beforeAssetSerializationPlugins as ((input: {
        graph: unknown;
        premodules: Array<{ path: string; getSource: () => Buffer }>;
      }) => Array<{ path: string; getSource: () => Buffer }>)[];
    };

    test('getSentryExpoConfig adds module metadata plugin with application key', () => {
      const plugins = getPlugins({ applicationKey: 'my-app', moduleMetadata: { team: 'mobile' } });

      expect(plugins).toHaveLength(2);
      const premodules = plugins[0]?.({ graph: {}, premodules: [] }) ?? [];
      expect(premodules.map(module => module.getSource().toString())).toEqual([
        expect.stringContaining('{"_sentryBundlerPluginAppKey:my-app":true,"team":"mobile"}'),
      ]);
    });

    test('getSentryExpoConfig does not add module metadata plugin without application key and metadata', () => {
      expect(getPlugins({})).toHaveLength(1);
    });

    test('withSentryConfig adds module metadata module to the serializer premodules', async () => {
      const customSerializer = jest.fn().mockReturnValue('');
      const config = withSentryConfig(
        { serializer: { customSerializer } },
        { applicationKey: 'my-app', enableSourceContextInDevelopment: false, optionsFile: false },
      );

      await config.serializer?.customSerializer?.(
        'index.js',
        [],
        { transformOptions: { hot: true } } as never,
        {} as never,
      );

      const premodules = customSerializer.mock.calls[0][1] as Array<{ getSource: () => Buffer }>;
      expect(premodules.map(module => module.getSource().toString())).toEqual([
        expect.stringContaining('{"_sentryBundlerPluginAppKey:my-app":true}'),
      ]);
    });
  });

  describe('web replay and feedback exclusion', () => {
    const SENTRY_BROWSER_BARREL = '/project/node_modules/@sentry/browser/build/npm/esm/prod/index.js';
    const WEB_ONLY_PACKAGES = ['@sentry-internal/replay', '@sentry-internal/feedback'];

    type ExclusionOptions = Pick<SentryExpoConfigOptions, 'includeWebReplay' | 'includeWebFeedback'>;

    let originalResolverMock: jest.Mock;

    beforeEach(() => {
      originalResolverMock = jest.fn();
    });

    describe.each([
      [
        'withSentryConfig',
        (options: ExclusionOptions) =>
          withSentryConfig(
            { resolver: { resolveRequest: originalResolverMock } },
            { ...options, enableSourceContextInDevelopment: false, optionsFile: false },
          ),
      ],
      [
        'getSentryExpoConfig',
        (options: ExclusionOptions) =>
          getSentryExpoConfig('/project/root', {
            ...options,
            injectReleaseForWeb: false,
            enableSourceContextInDevelopment: false,
            optionsFile: false,
            getDefaultConfig: jest.fn().mockReturnValue({ resolver: { resolveRequest: originalResolverMock } }),
          }),
      ],
    ])('%s', (_name, buildConfig) => {
      const resolve = (options: ExclusionOptions, moduleName: string, platform: string) => {
        const context = { resolveRequest: jest.fn(), originModulePath: SENTRY_BROWSER_BARREL };
        return buildConfig(options).resolver?.resolveRequest?.(context as never, moduleName, platform);
      };

      describe.each(WEB_ONLY_PACKAGES)('with %s', moduleName => {
        test.each(['android', 'ios'])('removes it on %s by default', platform => {
          expect(resolve({}, moduleName, platform)).toEqual({ type: 'empty' });
          expect(originalResolverMock).not.toHaveBeenCalled();
        });

        test('keeps it on web by default', () => {
          resolve({}, moduleName, 'web');
          expect(originalResolverMock).toHaveBeenCalledWith(expect.anything(), moduleName, 'web');
        });

        test('keeps it on android when the option is true', () => {
          resolve({ includeWebReplay: true, includeWebFeedback: true }, moduleName, 'android');
          expect(originalResolverMock).toHaveBeenCalledWith(expect.anything(), moduleName, 'android');
        });

        test('removes it on web when the option is false', () => {
          expect(resolve({ includeWebReplay: false, includeWebFeedback: false }, moduleName, 'web')).toEqual({
            type: 'empty',
          });
          expect(originalResolverMock).not.toHaveBeenCalled();
        });
      });

      test.each(['./feedbackSync.js', './feedbackAsync.js'])(
        'removes the @sentry/browser %s wrapper on android by default',
        moduleName => {
          expect(resolve({}, moduleName, 'android')).toEqual({ type: 'empty' });
          expect(originalResolverMock).not.toHaveBeenCalled();
        },
      );

      test('keeps other @sentry/browser modules on android by default', () => {
        resolve({}, './sdk.js', 'android');
        expect(originalResolverMock).toHaveBeenCalledWith(expect.anything(), './sdk.js', 'android');
      });
    });
  });

  describe('withSentryFramesCollapsed', () => {
    test('adds customizeFrames if undefined ', () => {
      const config = withSentryFramesCollapsed({});
      expect(config.symbolicator?.customizeFrame).toBeDefined();
    });

    test('wraps existing customizeFrames', async () => {
      const originalCustomizeFrame = jest.fn();
      const config = withSentryFramesCollapsed({ symbolicator: { customizeFrame: originalCustomizeFrame } });

      const customizeFrame = config.symbolicator?.customizeFrame;
      await customizeFrame?.(createMockMetroFrame('/app/index.js'));

      expect(config.symbolicator?.customizeFrame).not.toBe(originalCustomizeFrame);
      expect(originalCustomizeFrame).toHaveBeenCalledTimes(1);
    });

    // Resolved from the installed package, so the test fails if `@sentry/core` is no longer under `node_modules/@sentry/core`.
    test.each([
      ['cjs', require.resolve('@sentry/core')],
      ['esm', path.join(path.dirname(require.resolve('@sentry/core')), '..', 'esm', 'instrument', 'console.js')],
    ])('collapses the installed @sentry/core %s files', async (_build, file) => {
      const config = withSentryFramesCollapsed({});

      const customizedFrame = await config.symbolicator?.customizeFrame?.(createMockMetroFrame(file));

      expect(fs.existsSync(file)).toBe(true);
      expect(customizedFrame?.collapse).toBe(true);
    });

    test('collapses sentry internal frames with Windows path separators', async () => {
      const config = withSentryFramesCollapsed({});

      const customizedFrame = await config.symbolicator?.customizeFrame?.(
        createMockMetroFrame('C:\\app\\node_modules\\@sentry\\core\\build\\esm\\instrument\\console.js'),
      );

      expect(customizedFrame?.collapse).toBe(true);
    });

    test.each([
      '/app/src/instrument/console.js',
      '/app/node_modules/other/build/esm/utils/debug-logger.js',
      '/app/node_modules/@sentry/react/build/esm/errorboundary.js',
      '/app/node_modules/@sentry/core-extra/index.js',
    ])('does not collapse %s', async file => {
      const config = withSentryFramesCollapsed({});

      const customizedFrame = await config.symbolicator?.customizeFrame?.(createMockMetroFrame(file));

      expect(customizedFrame?.collapse).toBe(false);
    });
  });

  describe('withSentryBabelTransformer', () => {
    test.each([[{}], [{ transformer: {} }], [{ transformer: { hermesParser: true } }]])(
      "does not add babel transformer none is set in the config object '%o'",
      input => {
        expect(withSentryBabelTransformer(JSON.parse(JSON.stringify(input)), {})).toEqual(input);
      },
    );

    test('save default babel transformer path to environment variable', () => {
      const defaultBabelTransformerPath = '/default/babel/transformer';

      withSentryBabelTransformer(
        {
          transformer: {
            babelTransformerPath: defaultBabelTransformerPath,
          },
        },
        {},
      );

      expect(process.env[SENTRY_DEFAULT_BABEL_TRANSFORMER_PATH]).toBe(defaultBabelTransformerPath);
    });

    test('return config with sentry babel transformer path', () => {
      const defaultBabelTransformerPath = 'defaultBabelTransformerPath';

      const config = withSentryBabelTransformer(
        {
          transformer: {
            babelTransformerPath: defaultBabelTransformerPath,
          },
        },
        {},
      );

      expect(config.transformer?.babelTransformerPath).toBe(
        require.resolve('../../src/js/tools/sentryBabelTransformer'),
      );
    });

    test('save babel transformer options to environment variable', () => {
      withSentryBabelTransformer(
        {
          transformer: {
            babelTransformerPath: 'path/to/babel/transformer',
          },
        },
        {
          ignoredComponents: ['MyCustomComponent'],
        },
      );

      expect(process.env[SENTRY_BABEL_TRANSFORMER_OPTIONS]).toBe(
        JSON.stringify({
          annotateReactComponents: {
            ignoredComponents: ['MyCustomComponent'],
          },
          autoWrapExpoRouterErrorBoundary: false,
        }),
      );
    });

    test('gracefully handle none serializable babel transformer options', () => {
      withSentryBabelTransformer(
        {
          transformer: {
            babelTransformerPath: 'path/to/babel/transformer',
          },
        },
        {
          ignoredComponents: ['MyCustomComponent'],
          nonSerializable: BigInt(1),
        } as any,
      );

      expect(process.env[SENTRY_BABEL_TRANSFORMER_OPTIONS]).toBeUndefined();
    });
  });

  describe('withSentryResolver', () => {
    let originalResolverMock: any;

    // @ts-expect-error Can't see type CustomResolutionContext
    let contextMock: CustomResolutionContext;
    let config: MetroConfig = {};

    beforeEach(() => {
      originalResolverMock = jest.fn();
      contextMock = {
        resolveRequest: jest.fn(),
      };

      config = {
        resolver: {
          resolveRequest: originalResolverMock,
        },
      };
    });

    describe.each([
      ['new Metro', false, '0.70.0'],
      ['old Metro', true, '0.67.0'],
    ])('on %s', (description, oldMetro, metroVersion) => {
      beforeEach(() => {
        jest.resetModules();
        // Mock metro/package.json
        jest.mock('metro/package.json', () => ({
          version: metroVersion,
        }));
      });

      describe.each([['@sentry/replay'], ['@sentry-internal/replay']])('with %s', replayPackage => {
        test('keep Web Replay when platform is web and includeWebReplay is true', () => {
          const modifiedConfig = withSentryResolver(config, true);
          resolveRequest(modifiedConfig, contextMock, replayPackage, 'web');

          ExpectToBeCalledWithMetroParameters(originalResolverMock, contextMock, replayPackage, 'web');
        });

        test('removes Web Replay when platform is web and includeWebReplay is false', () => {
          const modifiedConfig = withSentryResolver(config, false);
          const result = resolveRequest(modifiedConfig, contextMock, replayPackage, 'web');

          expect(result).toEqual({ type: 'empty' });
          expect(originalResolverMock).not.toHaveBeenCalled();
        });

        test('keep Web Replay when platform is android and includeWebReplay is true', () => {
          const modifiedConfig = withSentryResolver(config, true);
          resolveRequest(modifiedConfig, contextMock, replayPackage, 'android');

          ExpectToBeCalledWithMetroParameters(originalResolverMock, contextMock, replayPackage, 'android');
        });

        test('removes Web Replay when platform is android and includeWebReplay is false', () => {
          const modifiedConfig = withSentryResolver(config, false);
          const result = resolveRequest(modifiedConfig, contextMock, replayPackage, 'android');

          expect(result).toEqual({ type: 'empty' });
          expect(originalResolverMock).not.toHaveBeenCalled();
        });

        test('removes Web Replay when platform is android and includeWebReplay is undefined', () => {
          const modifiedConfig = withSentryResolver(config, undefined);
          const result = resolveRequest(modifiedConfig, contextMock, replayPackage, 'android');

          expect(result).toEqual({ type: 'empty' });
          expect(originalResolverMock).not.toHaveBeenCalled();
        });

        test('keep Web Replay when platform is undefined and includeWebReplay is null', () => {
          const modifiedConfig = withSentryResolver(config, undefined);
          resolveRequest(modifiedConfig, contextMock, replayPackage, null);

          ExpectToBeCalledWithMetroParameters(originalResolverMock, contextMock, replayPackage, null);
        });

        test('keep Web Replay when platform is ios and includeWebReplay is true', () => {
          const modifiedConfig = withSentryResolver(config, true);
          resolveRequest(modifiedConfig, contextMock, replayPackage, 'ios');

          ExpectToBeCalledWithMetroParameters(originalResolverMock, contextMock, replayPackage, 'ios');
        });

        test('removes Web Replay when platform is ios and includeWebReplay is false', () => {
          const modifiedConfig = withSentryResolver(config, false);
          const result = resolveRequest(modifiedConfig, contextMock, replayPackage, 'ios');

          expect(result).toEqual({ type: 'empty' });
          expect(originalResolverMock).not.toHaveBeenCalled();
        });

        test('removes Web Replay when platform is ios and includeWebReplay is undefined', () => {
          const modifiedConfig = withSentryResolver(config, undefined);
          const result = resolveRequest(modifiedConfig, contextMock, replayPackage, 'ios');

          expect(result).toEqual({ type: 'empty' });
          expect(originalResolverMock).not.toHaveBeenCalled();
        });
      });

      test('calls originalResolver when moduleName is not @sentry/replay', () => {
        const modifiedConfig = withSentryResolver(config, true);
        const moduleName = 'some/other/module';
        resolveRequest(modifiedConfig, contextMock, moduleName, 'web');

        ExpectToBeCalledWithMetroParameters(originalResolverMock, contextMock, moduleName, 'web');
      });

      test('calls originalResolver when moduleName is not @sentry/replay and includeWebReplay set to false', () => {
        const modifiedConfig = withSentryResolver(config, false);
        const moduleName = 'some/other/module';
        resolveRequest(modifiedConfig, contextMock, moduleName, 'web');

        ExpectToBeCalledWithMetroParameters(originalResolverMock, contextMock, moduleName, 'web');
      });

      test('calls default resolver on new metro resolver when originalResolver is not provided', () => {
        if (oldMetro) {
          return;
        }

        const modifiedConfig = withSentryResolver({ resolver: {} }, true);
        const moduleName = 'some/other/module';
        const platform = 'web';
        resolveRequest(modifiedConfig, contextMock, moduleName, platform);

        ExpectToBeCalledWithMetroParameters(contextMock.resolveRequest, contextMock, moduleName, platform);
      });

      test('throws error when running on old metro and includeWebReplay is set to false', () => {
        if (!oldMetro) {
          return;
        }

        // @ts-expect-error mock.
        const mockExit = jest.spyOn(process, 'exit').mockImplementation(() => {});
        const modifiedConfig = withSentryResolver({ resolver: {} }, true);
        const moduleName = 'some/other/module';
        resolveRequest(modifiedConfig, contextMock, moduleName, 'web');

        expect(mockExit).toHaveBeenCalledWith(-1);
      });

      type CustomResolverBeforeMetro067 = (
        // @ts-expect-error Can't see type CustomResolutionContext
        context: CustomResolutionContext,
        realModuleName: string,
        platform: string | null,
        moduleName?: string,
        // @ts-expect-error Can't see type CustomResolutionContext
      ) => Resolution;

      function resolveRequest(
        metroConfig: MetroConfig,
        context: any,
        moduleName: string,
        platform: string | null,
        // @ts-expect-error Can't see type Resolution.
      ): Resolution {
        if (oldMetro) {
          const resolver = metroConfig.resolver?.resolveRequest as CustomResolverBeforeMetro067;
          // On older Metro the resolveRequest is the creater resolver.
          context.resolveRequest = resolver;
          return resolver(context, `real${moduleName}`, platform, moduleName);
        }
        return metroConfig.resolver?.resolveRequest?.(context, moduleName, platform);
      }

      function ExpectToBeCalledWithMetroParameters(
        received: CustomResolverBeforeMetro067,
        contextMock: CustomResolverBeforeMetro067,
        moduleName: string,
        platform: string | null,
      ) {
        if (oldMetro) {
          expect(received).toHaveBeenCalledWith(contextMock, `real${moduleName}`, platform, moduleName);
        } else {
          expect(received).toHaveBeenCalledWith(contextMock, moduleName, platform);
        }
      }
    });
  });
  describe('withSentryFeedbackResolver', () => {
    let originalResolverMock: any;

    // @ts-expect-error Can't see type CustomResolutionContext
    let contextMock: CustomResolutionContext;
    let config: MetroConfig = {};

    beforeEach(() => {
      originalResolverMock = jest.fn();
      contextMock = {
        resolveRequest: jest.fn(),
      };

      config = {
        resolver: {
          resolveRequest: originalResolverMock,
        },
      };
    });

    describe.each([
      ['new Metro', false, '0.70.0'],
      ['old Metro', true, '0.67.0'],
    ])('on %s', (_description, oldMetro, metroVersion) => {
      beforeEach(() => {
        jest.resetModules();
        // Mock metro/package.json
        jest.mock('metro/package.json', () => ({
          version: metroVersion,
        }));
      });

      describe.each([['@sentry-internal/feedback'], ['@sentry/feedback']])('with %s', feedbackPackage => {
        test('keep Feedback when platform is web and includeWebFeedback is true', () => {
          const modifiedConfig = withSentryFeedbackResolver(config, true);
          resolveRequest(modifiedConfig, contextMock, feedbackPackage, 'web');

          ExpectToBeCalledWithMetroParameters(originalResolverMock, contextMock, feedbackPackage, 'web');
        });

        test('removes Feedback when platform is web and includeWebFeedback is false', () => {
          const modifiedConfig = withSentryFeedbackResolver(config, false);
          const result = resolveRequest(modifiedConfig, contextMock, feedbackPackage, 'web');

          expect(result).toEqual({ type: 'empty' });
          expect(originalResolverMock).not.toHaveBeenCalled();
        });

        test('keep Feedback when platform is android and includeWebFeedback is true', () => {
          const modifiedConfig = withSentryFeedbackResolver(config, true);
          resolveRequest(modifiedConfig, contextMock, feedbackPackage, 'android');

          ExpectToBeCalledWithMetroParameters(originalResolverMock, contextMock, feedbackPackage, 'android');
        });

        test('removes Feedback when platform is android and includeWebFeedback is false', () => {
          const modifiedConfig = withSentryFeedbackResolver(config, false);
          const result = resolveRequest(modifiedConfig, contextMock, feedbackPackage, 'android');

          expect(result).toEqual({ type: 'empty' });
          expect(originalResolverMock).not.toHaveBeenCalled();
        });

        test('removes Feedback when platform is android and includeWebFeedback is undefined', () => {
          const modifiedConfig = withSentryFeedbackResolver(config, undefined);
          const result = resolveRequest(modifiedConfig, contextMock, feedbackPackage, 'android');

          expect(result).toEqual({ type: 'empty' });
          expect(originalResolverMock).not.toHaveBeenCalled();
        });

        test('keep Feedback when platform is undefined and includeWebFeedback is null', () => {
          const modifiedConfig = withSentryFeedbackResolver(config, undefined);
          resolveRequest(modifiedConfig, contextMock, feedbackPackage, null);

          ExpectToBeCalledWithMetroParameters(originalResolverMock, contextMock, feedbackPackage, null);
        });

        test('keep Feedback when platform is ios and includeWebFeedback is true', () => {
          const modifiedConfig = withSentryFeedbackResolver(config, true);
          resolveRequest(modifiedConfig, contextMock, feedbackPackage, 'ios');

          ExpectToBeCalledWithMetroParameters(originalResolverMock, contextMock, feedbackPackage, 'ios');
        });

        test('removes Feedback when platform is ios and includeWebFeedback is false', () => {
          const modifiedConfig = withSentryFeedbackResolver(config, false);
          const result = resolveRequest(modifiedConfig, contextMock, feedbackPackage, 'ios');

          expect(result).toEqual({ type: 'empty' });
          expect(originalResolverMock).not.toHaveBeenCalled();
        });

        test('removes Feedback when platform is ios and includeWebFeedback is undefined', () => {
          const modifiedConfig = withSentryFeedbackResolver(config, undefined);
          const result = resolveRequest(modifiedConfig, contextMock, feedbackPackage, 'ios');

          expect(result).toEqual({ type: 'empty' });
          expect(originalResolverMock).not.toHaveBeenCalled();
        });
      });

      describe.each([['./feedbackSync.js'], ['./feedbackAsync.js']])('with %s from @sentry/browser', wrapperModule => {
        const SENTRY_BROWSER_ORIGIN = '/project/node_modules/@sentry/browser/build/npm/esm/prod/index.js';

        let browserContextMock: any;

        beforeEach(() => {
          browserContextMock = {
            resolveRequest: jest.fn(),
            originModulePath: SENTRY_BROWSER_ORIGIN,
          };
        });

        test('removes wrapper when includeWebFeedback is false', () => {
          const modifiedConfig = withSentryFeedbackResolver(config, false);
          const result = resolveRequest(modifiedConfig, browserContextMock, wrapperModule, 'android');

          expect(result).toEqual({ type: 'empty' });
          expect(originalResolverMock).not.toHaveBeenCalled();
        });

        test('removes wrapper when includeWebFeedback is undefined on native', () => {
          const modifiedConfig = withSentryFeedbackResolver(config, undefined);
          const result = resolveRequest(modifiedConfig, browserContextMock, wrapperModule, 'ios');

          expect(result).toEqual({ type: 'empty' });
          expect(originalResolverMock).not.toHaveBeenCalled();
        });

        test('keeps wrapper when includeWebFeedback is true', () => {
          const modifiedConfig = withSentryFeedbackResolver(config, true);
          resolveRequest(modifiedConfig, browserContextMock, wrapperModule, 'web');

          ExpectToBeCalledWithMetroParameters(originalResolverMock, browserContextMock, wrapperModule, 'web');
        });

        test('removes wrapper when origin path uses Windows separators', () => {
          const windowsContextMock = {
            resolveRequest: jest.fn(),
            originModulePath: 'C:\\project\\node_modules\\@sentry\\browser\\build\\npm\\esm\\prod\\index.js',
          };
          const modifiedConfig = withSentryFeedbackResolver(config, false);
          const result = resolveRequest(modifiedConfig, windowsContextMock, wrapperModule, 'ios');

          expect(result).toEqual({ type: 'empty' });
          expect(originalResolverMock).not.toHaveBeenCalled();
        });

        test('keeps wrapper when origin is not @sentry/browser', () => {
          const nonBrowserContextMock = {
            resolveRequest: jest.fn(),
            originModulePath: '/project/node_modules/some-other-package/index.js',
          };
          const modifiedConfig = withSentryFeedbackResolver(config, false);
          resolveRequest(modifiedConfig, nonBrowserContextMock, wrapperModule, 'android');

          ExpectToBeCalledWithMetroParameters(originalResolverMock, nonBrowserContextMock, wrapperModule, 'android');
        });
      });

      test('calls originalResolver when moduleName is not @sentry-internal/feedback', () => {
        const modifiedConfig = withSentryFeedbackResolver(config, true);
        const moduleName = 'some/other/module';
        resolveRequest(modifiedConfig, contextMock, moduleName, 'web');

        ExpectToBeCalledWithMetroParameters(originalResolverMock, contextMock, moduleName, 'web');
      });

      test('calls originalResolver when moduleName is not @sentry-internal/feedback and includeWebFeedback set to false', () => {
        const modifiedConfig = withSentryFeedbackResolver(config, false);
        const moduleName = 'some/other/module';
        resolveRequest(modifiedConfig, contextMock, moduleName, 'web');

        ExpectToBeCalledWithMetroParameters(originalResolverMock, contextMock, moduleName, 'web');
      });

      test('calls default resolver on new metro resolver when originalResolver is not provided', () => {
        if (oldMetro) {
          return;
        }

        const modifiedConfig = withSentryFeedbackResolver({ resolver: {} }, true);
        const moduleName = 'some/other/module';
        const platform = 'web';
        resolveRequest(modifiedConfig, contextMock, moduleName, platform);

        ExpectToBeCalledWithMetroParameters(contextMock.resolveRequest, contextMock, moduleName, platform);
      });

      test('throws error when running on old metro and includeWebFeedback is set to false', () => {
        if (!oldMetro) {
          return;
        }

        // @ts-expect-error mock.
        const mockExit = jest.spyOn(process, 'exit').mockImplementation(() => {});
        const modifiedConfig = withSentryFeedbackResolver({ resolver: {} }, true);
        const moduleName = 'some/other/module';
        resolveRequest(modifiedConfig, contextMock, moduleName, 'web');

        expect(mockExit).toHaveBeenCalledWith(-1);
      });

      type CustomResolverBeforeMetro067 = (
        // @ts-expect-error Can't see type CustomResolutionContext
        context: CustomResolutionContext,
        realModuleName: string,
        platform: string | null,
        moduleName?: string,
        // @ts-expect-error Can't see type CustomResolutionContext
      ) => Resolution;

      function resolveRequest(
        metroConfig: MetroConfig,
        context: any,
        moduleName: string,
        platform: string | null,
        // @ts-expect-error Can't see type Resolution.
      ): Resolution {
        if (oldMetro) {
          const resolver = metroConfig.resolver?.resolveRequest as CustomResolverBeforeMetro067;
          // On older Metro the resolveRequest is the creater resolver.
          context.resolveRequest = resolver;
          return resolver(context, `real${moduleName}`, platform, moduleName);
        }
        return metroConfig.resolver?.resolveRequest?.(context, moduleName, platform);
      }

      function ExpectToBeCalledWithMetroParameters(
        received: CustomResolverBeforeMetro067,
        contextMock: CustomResolverBeforeMetro067,
        moduleName: string,
        platform: string | null,
      ) {
        if (oldMetro) {
          expect(received).toHaveBeenCalledWith(contextMock, `real${moduleName}`, platform, moduleName);
        } else {
          expect(received).toHaveBeenCalledWith(contextMock, moduleName, platform);
        }
      }
    });
  });
  describe('withSentryWebViewResolver', () => {
    const APP_ORIGIN = '/project/src/screens/Store.tsx';
    const SHIM_ORIGIN = '/project/node_modules/@sentry/react-native/dist/js/tracing/reactNativeWebViewShim.js';

    let originalResolverMock: jest.Mock;
    // @ts-expect-error Can't see type CustomResolutionContext
    let contextMock: CustomResolutionContext;
    let config: MetroConfig;

    beforeEach(() => {
      originalResolverMock = jest.fn().mockReturnValue({ type: 'sourceFile', filePath: '/resolved' });
      contextMock = {
        resolveRequest: jest.fn(),
        originModulePath: APP_ORIGIN,
      };
      config = {
        projectRoot: '/project',
        resolver: {
          resolveRequest: originalResolverMock,
        },
      };
    });

    test.each(['android', 'ios'])('resolves react-native-webview to the Sentry shim on %s', platform => {
      const modifiedConfig = withSentryWebViewResolver(config);

      const result = modifiedConfig.resolver?.resolveRequest?.(contextMock, 'react-native-webview', platform);

      expect(result).toEqual({
        type: 'sourceFile',
        filePath: expect.stringMatching(/[\\/]tracing[\\/]reactNativeWebViewShim\.js$/),
      });
      // Redirected only after the importer and the project root resolve the same copy.
      expect(originalResolverMock).toHaveBeenCalledWith(contextMock, 'react-native-webview', platform);
      expect(originalResolverMock).toHaveBeenCalledWith(
        expect.objectContaining({ originModulePath: path.join('/project', 'package.json') }),
        'react-native-webview',
        platform,
      );
    });

    test.each(['web', null])('keeps react-native-webview on platform %s', platform => {
      const modifiedConfig = withSentryWebViewResolver(config);

      modifiedConfig.resolver?.resolveRequest?.(contextMock, 'react-native-webview', platform);

      expect(originalResolverMock).toHaveBeenCalledWith(contextMock, 'react-native-webview', platform);
    });

    test("resolves the shim's own import of react-native-webview from the project root", () => {
      const modifiedConfig = withSentryWebViewResolver(config);
      const shimContext = { ...contextMock, originModulePath: SHIM_ORIGIN };

      const result = modifiedConfig.resolver?.resolveRequest?.(shimContext, 'react-native-webview', 'ios');

      expect(result).toEqual({ type: 'sourceFile', filePath: '/resolved' });
      expect(originalResolverMock).toHaveBeenCalledWith(
        expect.objectContaining({ originModulePath: path.join('/project', 'package.json') }),
        'react-native-webview',
        'ios',
      );
    });

    test('uses the default resolver when no custom resolver is set', () => {
      const defaultResolver = jest.fn().mockReturnValue({ type: 'sourceFile', filePath: '/real-webview' });
      const modifiedConfig = withSentryWebViewResolver({ projectRoot: '/project' });
      const shimContext = { ...contextMock, resolveRequest: defaultResolver, originModulePath: SHIM_ORIGIN };

      const result = modifiedConfig.resolver?.resolveRequest?.(shimContext, 'react-native-webview', 'android');

      expect(result).toEqual({ type: 'sourceFile', filePath: '/real-webview' });
      expect(defaultResolver).toHaveBeenCalledWith(
        expect.objectContaining({ originModulePath: path.join('/project', 'package.json') }),
        'react-native-webview',
        'android',
      );
    });

    test('keeps subpath imports of react-native-webview', () => {
      const modifiedConfig = withSentryWebViewResolver(config);

      modifiedConfig.resolver?.resolveRequest?.(contextMock, 'react-native-webview/lib/WebViewTypes', 'ios');

      expect(originalResolverMock).toHaveBeenCalledWith(contextMock, 'react-native-webview/lib/WebViewTypes', 'ios');
    });

    test('keeps other modules', () => {
      const modifiedConfig = withSentryWebViewResolver(config);

      modifiedConfig.resolver?.resolveRequest?.(contextMock, 'react-native', 'android');

      expect(originalResolverMock).toHaveBeenCalledWith(contextMock, 'react-native', 'android');
    });

    describe('when react-native-webview does not resolve to the project root copy', () => {
      const ROOT_COPY = '/project/node_modules/react-native-webview/index.js';
      const NESTED_COPY = '/project/node_modules/ui/node_modules/react-native-webview/index.js';
      const isProjectRoot = (context: { originModulePath?: string }) =>
        context.originModulePath === path.join('/project', 'package.json');

      test('throws the resolution error unchanged when react-native-webview is not installed', () => {
        // E.g. a library's optional `try { require('react-native-webview') } catch {}`.
        const notFound = new Error('Unable to resolve module react-native-webview');
        originalResolverMock.mockImplementation(() => {
          throw notFound;
        });
        const modifiedConfig = withSentryWebViewResolver(config);

        expect(() => modifiedConfig.resolver?.resolveRequest?.(contextMock, 'react-native-webview', 'android')).toThrow(
          notFound,
        );
      });

      test('keeps a nested copy when the project root does not resolve react-native-webview', () => {
        originalResolverMock.mockImplementation((context: { originModulePath?: string }) => {
          if (isProjectRoot(context)) {
            throw new Error('Unable to resolve module react-native-webview');
          }
          return { type: 'sourceFile', filePath: NESTED_COPY };
        });
        const modifiedConfig = withSentryWebViewResolver(config);

        const result = modifiedConfig.resolver?.resolveRequest?.(contextMock, 'react-native-webview', 'ios');

        expect(result).toEqual({ type: 'sourceFile', filePath: NESTED_COPY });
      });

      test('keeps the importer copy when it differs from the project root copy', () => {
        originalResolverMock.mockImplementation((context: { originModulePath?: string }) => ({
          type: 'sourceFile',
          filePath: isProjectRoot(context) ? ROOT_COPY : NESTED_COPY,
        }));
        const modifiedConfig = withSentryWebViewResolver(config);

        const result = modifiedConfig.resolver?.resolveRequest?.(contextMock, 'react-native-webview', 'android');

        expect(result).toEqual({ type: 'sourceFile', filePath: NESTED_COPY });
      });

      test('resolves react-native-webview from the project root once per platform', () => {
        originalResolverMock.mockReturnValue({ type: 'sourceFile', filePath: ROOT_COPY });
        const modifiedConfig = withSentryWebViewResolver(config);

        modifiedConfig.resolver?.resolveRequest?.(contextMock, 'react-native-webview', 'android');
        modifiedConfig.resolver?.resolveRequest?.(contextMock, 'react-native-webview', 'android');
        modifiedConfig.resolver?.resolveRequest?.(contextMock, 'react-native-webview', 'ios');

        const projectRootCalls = originalResolverMock.mock.calls.filter(([context]) => isProjectRoot(context));
        expect(projectRootCalls.map(([, , platform]) => platform)).toEqual(['android', 'ios']);
      });
    });

    describe.each([
      [
        'withSentryConfig',
        (options: { includeWebViewTracing?: boolean }) =>
          withSentryConfig(config, { ...options, enableSourceContextInDevelopment: false, optionsFile: false }),
      ],
      [
        'getSentryExpoConfig',
        (options: { includeWebViewTracing?: boolean }) =>
          getSentryExpoConfig('/project', {
            ...options,
            injectReleaseForWeb: false,
            enableSourceContextInDevelopment: false,
            optionsFile: false,
            getDefaultConfig: jest.fn().mockReturnValue(config),
          }),
      ],
    ])('%s', (_name, buildConfig) => {
      test('resolves react-native-webview to the Sentry shim by default', () => {
        const result = buildConfig({}).resolver?.resolveRequest?.(contextMock, 'react-native-webview', 'ios');

        expect((result as { filePath: string }).filePath).toMatch(/reactNativeWebViewShim\.js$/);
      });

      test('keeps react-native-webview when includeWebViewTracing is false', () => {
        const result = buildConfig({ includeWebViewTracing: false }).resolver?.resolveRequest?.(
          contextMock,
          'react-native-webview',
          'ios',
        );

        expect(result).toEqual({ type: 'sourceFile', filePath: '/resolved' });
      });
    });
  });

  describe('withSentryExcludeServerOnlyResolver', () => {
    const SENTRY_CORE_ORIGIN = '/project/node_modules/@sentry/core/build/esm/index.js';

    let originalResolverMock: any;

    // @ts-expect-error Can't see type CustomResolutionContext
    let contextMock: CustomResolutionContext;
    let config: MetroConfig = {};

    beforeEach(() => {
      originalResolverMock = jest.fn();
      contextMock = {
        resolveRequest: jest.fn(),
        originModulePath: SENTRY_CORE_ORIGIN,
      };

      config = {
        resolver: {
          resolveRequest: originalResolverMock,
        },
      };
    });

    describe.each([
      ['./integrations/mcp-server/index.js'],
      ['./integrations/http/index.js'],
      ['./integrations/express.js'],
      ['./integrations/postgresjs.js'],
      ['./integrations/requestdata.js'],
      ['./integrations/consola.js'],
      ['./integrations/spanStreaming.js'],
      ['./tracing/openai/index.js'],
      ['./tracing/anthropic-ai/index.js'],
      ['./tracing/google-genai/index.js'],
      ['./tracing/vercel-ai/index.js'],
      ['./tracing/langchain/index.js'],
      ['./tracing/langgraph/index.js'],
      ['./utils/ai/providerSkip.js'],
    ])('with server-only module %s from @sentry/core', serverOnlyModule => {
      test('removes module when platform is android', () => {
        const modifiedConfig = withSentryExcludeServerOnlyResolver(config);
        const result = modifiedConfig.resolver?.resolveRequest?.(contextMock, serverOnlyModule, 'android');

        expect(result).toEqual({ type: 'empty' });
        expect(originalResolverMock).not.toHaveBeenCalled();
      });

      test('removes module when platform is ios', () => {
        const modifiedConfig = withSentryExcludeServerOnlyResolver(config);
        const result = modifiedConfig.resolver?.resolveRequest?.(contextMock, serverOnlyModule, 'ios');

        expect(result).toEqual({ type: 'empty' });
        expect(originalResolverMock).not.toHaveBeenCalled();
      });

      test('keeps module when platform is web', () => {
        const modifiedConfig = withSentryExcludeServerOnlyResolver(config);
        modifiedConfig.resolver?.resolveRequest?.(contextMock, serverOnlyModule, 'web');

        expect(originalResolverMock).toHaveBeenCalledWith(contextMock, serverOnlyModule, 'web');
      });

      test('keeps module when platform is null', () => {
        const modifiedConfig = withSentryExcludeServerOnlyResolver(config);
        modifiedConfig.resolver?.resolveRequest?.(contextMock, serverOnlyModule, null);

        expect(originalResolverMock).toHaveBeenCalledWith(contextMock, serverOnlyModule, null);
      });
    });

    test('removes module when origin path uses Windows separators', () => {
      const windowsContext = {
        ...contextMock,
        originModulePath: 'C:\\project\\node_modules\\@sentry\\core\\build\\esm\\index.js',
      };
      const modifiedConfig = withSentryExcludeServerOnlyResolver(config);
      const result = modifiedConfig.resolver?.resolveRequest?.(windowsContext, './tracing/openai/index.js', 'android');

      expect(result).toEqual({ type: 'empty' });
      expect(originalResolverMock).not.toHaveBeenCalled();
    });

    test('does not exclude modules when origin is not @sentry/core', () => {
      const nonSentryContext = {
        ...contextMock,
        originModulePath: '/project/node_modules/some-other-package/index.js',
      };
      const modifiedConfig = withSentryExcludeServerOnlyResolver(config);
      modifiedConfig.resolver?.resolveRequest?.(nonSentryContext, './tracing/openai/index.js', 'android');

      expect(originalResolverMock).toHaveBeenCalledWith(nonSentryContext, './tracing/openai/index.js', 'android');
    });

    test('does not exclude modules when originModulePath is not available', () => {
      const noOriginContext = {
        resolveRequest: jest.fn(),
      };
      const modifiedConfig = withSentryExcludeServerOnlyResolver(config);
      modifiedConfig.resolver?.resolveRequest?.(noOriginContext, './tracing/openai/index.js', 'android');

      expect(originalResolverMock).toHaveBeenCalledWith(noOriginContext, './tracing/openai/index.js', 'android');
    });

    test('calls originalResolver for non-AI modules on native platforms', () => {
      const modifiedConfig = withSentryExcludeServerOnlyResolver(config);
      modifiedConfig.resolver?.resolveRequest?.(contextMock, './exports.js', 'android');

      expect(originalResolverMock).toHaveBeenCalledWith(contextMock, './exports.js', 'android');
    });

    test('falls back to context.resolveRequest when no originalResolver', () => {
      const modifiedConfig = withSentryExcludeServerOnlyResolver({ resolver: {} });
      modifiedConfig.resolver?.resolveRequest?.(contextMock, './exports.js', 'android');

      expect(contextMock.resolveRequest).toHaveBeenCalledWith(contextMock, './exports.js', 'android');
    });

    test('exits process on old Metro when context.resolveRequest is the resolver itself (infinite recursion guard)', () => {
      // @ts-expect-error mock.
      const mockExit = jest.spyOn(process, 'exit').mockImplementation(() => {});
      const modifiedConfig = withSentryExcludeServerOnlyResolver({ resolver: {} });

      const resolver = modifiedConfig.resolver?.resolveRequest;
      // Simulate old Metro behavior where context.resolveRequest === the resolver itself
      const oldMetroContext = { resolveRequest: resolver };
      resolver?.(oldMetroContext, './exports.js', 'android');

      expect(mockExit).toHaveBeenCalledWith(-1);
    });
  });
  describe('feedback resolver handles @sentry/browser barrel imports', () => {
    const SENTRY_BROWSER_BARREL = '/project/node_modules/@sentry/browser/build/npm/esm/prod/index.js';

    const browserBarrelImports = [
      { moduleName: './feedbackSync.js', shouldBeEmpty: true },
      { moduleName: './feedbackAsync.js', shouldBeEmpty: true },
      { moduleName: '@sentry/feedback', shouldBeEmpty: true },
      { moduleName: '@sentry-internal/feedback', shouldBeEmpty: true },
      { moduleName: '@sentry-internal/replay', shouldBeEmpty: false },
      { moduleName: '@sentry-internal/replay-canvas', shouldBeEmpty: false },
      { moduleName: '@sentry-internal/browser-utils', shouldBeEmpty: false },
      { moduleName: '@sentry/core/browser', shouldBeEmpty: false },
      { moduleName: './helpers.js', shouldBeEmpty: false },
      { moduleName: './client.js', shouldBeEmpty: false },
      { moduleName: './sdk.js', shouldBeEmpty: false },
      { moduleName: './userfeedback.js', shouldBeEmpty: false },
    ];

    test.each(browserBarrelImports)(
      '$moduleName is resolved to empty=$shouldBeEmpty when includeWebFeedback is false',
      ({ moduleName, shouldBeEmpty }) => {
        const originalResolver = jest.fn();
        const config: MetroConfig = {
          resolver: { resolveRequest: originalResolver },
        };
        const context = {
          resolveRequest: jest.fn(),
          originModulePath: SENTRY_BROWSER_BARREL,
        };

        const modifiedConfig = withSentryFeedbackResolver(config, false);
        const result = modifiedConfig.resolver?.resolveRequest?.(context, moduleName, 'android');

        if (shouldBeEmpty) {
          expect(result).toEqual({ type: 'empty' });
          expect(originalResolver).not.toHaveBeenCalled();
        } else {
          expect(result).not.toEqual({ type: 'empty' });
          expect(originalResolver).toHaveBeenCalled();
        }
      },
    );
  });
});

// function create mock metro frame
function createMockMetroFrame(file: string): MetroFrame {
  return { file };
}
