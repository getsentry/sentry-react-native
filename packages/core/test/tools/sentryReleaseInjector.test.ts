import type { MixedOutput, Module, ReadOnlyGraph } from 'metro';

import { unstableReleaseConstantsPlugin } from '../../src/js/tools/sentryReleaseInjector';

const mockedExpoConfigRequire = jest.fn();

jest.mock('@expo/config', () => ({
  getConfig: mockedExpoConfigRequire,
}));

describe('Sentry Release Injector', () => {
  beforeEach(() => {
    mockedExpoConfigRequire.mockReturnValue({
      exp: {
        name: 'TestApp',
        version: '1.0.0',
      },
    });
  });

  test('unstableReleaseConstantsPlugin returns premodules if not web', () => {
    const projectRoot = '/some/project/root';
    const graph = {
      transformOptions: { platform: 'ios' },
    } as unknown as ReadOnlyGraph<MixedOutput>;
    const premodules = [{ path: 'someModule.js' }] as Module[];

    const plugin = unstableReleaseConstantsPlugin(projectRoot);
    const result = plugin({ graph, premodules: [...premodules] });

    expect(result).toEqual(premodules);
  });

  test('unstableReleaseConstantsPlugin returns premodules with Sentry release constants if web', () => {
    const projectRoot = '/some/project/root';
    const graph = {
      transformOptions: { platform: 'web' },
    } as unknown as ReadOnlyGraph<MixedOutput>;
    const premodules = [{ path: 'someModule.js' }] as Module[];

    const plugin = unstableReleaseConstantsPlugin(projectRoot);
    const result = plugin({ graph, premodules });

    expect(result.length).toBe(premodules.length + 1);
    expect(result[0]?.path).toBe('__sentryReleaseConstants__');
    expect(result[0]?.getSource().toString()).toEqual(
      'var SENTRY_RELEASE;SENTRY_RELEASE={name: "TestApp", version: "1.0.0"};',
    );
  });

  test('unstableReleaseConstantsPlugin escapes values that would break out of the string literal', () => {
    mockedExpoConfigRequire.mockReturnValue({
      exp: {
        name: 'App", evil();//',
        version: '1.0\\"',
      },
    });
    const projectRoot = '/some/project/root';
    const graph = {
      transformOptions: { platform: 'web' },
    } as unknown as ReadOnlyGraph<MixedOutput>;
    const premodules = [{ path: 'someModule.js' }] as Module[];

    const plugin = unstableReleaseConstantsPlugin(projectRoot);
    const result = plugin({ graph, premodules });

    expect(result[0]?.getSource().toString()).toEqual(
      'var SENTRY_RELEASE;SENTRY_RELEASE={name: "App\\", evil();//", version: "1.0\\\\\\""};',
    );
  });

  describe.each(['node', 'react-server'])('server environment %s', environment => {
    const releaseSnippet = 'var SENTRY_RELEASE;SENTRY_RELEASE={name: "TestApp", version: "1.0.0"};';
    const graph = {
      transformOptions: { platform: 'web', customTransformOptions: { environment } },
    } as unknown as ReadOnlyGraph<MixedOutput>;

    test('appends the release constants to the prelude without adding a module or a line', () => {
      const prelude = mockPreludeModule('var __DEV__=false;');
      const premodules = [prelude, { path: 'someModule.js' }] as Module[];

      const result = unstableReleaseConstantsPlugin('/some/project/root')({ graph, premodules });

      expect(result.map(module => module.path)).toEqual(['__prelude__', 'someModule.js']);
      expect(result[0]?.output[0]?.data.code).toEqual(`var __DEV__=false;${releaseSnippet}`);
      expect(result[0]?.getSource().toString()).toEqual(`var __DEV__=false;${releaseSnippet}`);
      expect(result[0]?.output[0]?.data.lineCount).toBe(1);
    });

    test('does not mutate the prelude shared with the Metro revision', () => {
      const prelude = mockPreludeModule('var __DEV__=false;');

      const result = unstableReleaseConstantsPlugin('/some/project/root')({ graph, premodules: [prelude] });

      expect(result[0]).not.toBe(prelude);
      expect(prelude.output[0]?.data.code).toEqual('var __DEV__=false;');
      expect(prelude.getSource().toString()).toEqual('var __DEV__=false;');
    });

    test('keeps a trailing line break of the prelude last', () => {
      const premodules = [mockPreludeModule('var __DEV__=false;\n')];

      const result = unstableReleaseConstantsPlugin('/some/project/root')({ graph, premodules });

      expect(result[0]?.output[0]?.data.code).toEqual(`var __DEV__=false;${releaseSnippet}\n`);
    });

    test('skips the injection if there is no prelude module', () => {
      const premodules = [{ path: 'someModule.js' }] as Module[];

      const result = unstableReleaseConstantsPlugin('/some/project/root')({ graph, premodules });

      expect(result).toEqual(premodules);
    });
  });
});

function mockPreludeModule(code: string): Module {
  return {
    dependencies: new Map(),
    getSource: () => Buffer.from(code),
    inverseDependencies: new Set(),
    path: '__prelude__',
    output: [{ type: 'js/script/virtual', data: { code, lineCount: 1, map: [] } }],
  } as unknown as Module;
}
