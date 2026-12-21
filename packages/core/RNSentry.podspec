require_relative './scripts/sentry_utils.rb'
require 'json'
version = JSON.parse(File.read('package.json'))["version"]

rn_package = parse_rn_package_json()
rn_version = get_rn_version(rn_package)
is_hermes_default = is_hermes_default(rn_version)
is_profiling_supported = is_profiling_supported(rn_version)
is_new_hermes_runtime = is_new_hermes_runtime(rn_version)

# Use different Folly configuration for RN 0.80.0+
if should_use_folly_flags(rn_version)
  # For older RN versions, keep the original Folly configuration
  folly_flags = ' -DFOLLY_NO_CONFIG -DFOLLY_MOBILE=1 -DFOLLY_USE_LIBCPP=1'
  folly_compiler_flags = folly_flags + ' ' + '-Wno-comma -Wno-shorten-64-to-32'
else
  # For RN 0.80+, don't use the incompatible Folly flags
  folly_compiler_flags = ''
end

is_new_arch_enabled = ENV["RCT_NEW_ARCH_ENABLED"] == "1"
is_using_hermes = (ENV['USE_HERMES'] == nil && is_hermes_default) || ENV['USE_HERMES'] == '1'
new_arch_enabled_flag = (is_new_arch_enabled ? folly_compiler_flags + " -DRCT_NEW_ARCH_ENABLED" : "")
sentry_profiling_supported_flag = (is_profiling_supported ? " -DSENTRY_PROFILING_SUPPORTED=1" : "")
new_hermes_runtime_flag = (is_new_hermes_runtime ? " -DNEW_HERMES_RUNTIME" : "")
other_cflags = "$(inherited)" + new_arch_enabled_flag + sentry_profiling_supported_flag + new_hermes_runtime_flag

Pod::Spec.new do |s|
  s.name           = 'RNSentry'
  s.version        = version
  s.license        = 'MIT'
  s.summary        = 'Official Sentry SDK for react-native'
  s.author         = 'Sentry'
  s.homepage       = "https://github.com/getsentry/sentry-react-native"
  s.source         = { :git => 'https://github.com/getsentry/sentry-react-native.git', :tag => "#{s.version}"}

  s.ios.deployment_target = "12.0"
  s.osx.deployment_target = "10.13"
  s.tvos.deployment_target = "11.0"
  s.visionos.deployment_target = "1.0" if s.respond_to?(:visionos)

  s.preserve_paths = '*.js'

  # `cpp/` holds platform-agnostic C++ used by both iOS and Android. On iOS it
  # is pulled in here; on Android it is compiled by the dedicated CMake target
  # in `android/CMakeLists.txt`. The files are guarded with
  # `RCT_NEW_ARCH_ENABLED` so they compile to empty TUs on Old Arch.
  #
  # Swift is compiled unconditionally because `RNSentryInternal.swift` is
  # the sole ObjC↔Swift bridge over `SentrySDK.internal.*` — every `.m`/
  # `.mm` file in this pod calls into it. That makes RNSentry a Swift pod
  # in CocoaPods' eyes, which in turn requires modular headers from its
  # ObjC dependencies.
  s.source_files = 'ios/**/*.{h,m,mm,swift}', 'cpp/**/*.{h,cpp}'
  # `ios/include/RNSentry/` mirrors the public headers for Swift Package
  # Manager, which has no header maps (see `Package.swift`). CocoaPods builds
  # the namespaced spelling itself, and picking the mirrors up here would give
  # the pod two headers per public name.
  s.exclude_files = 'ios/include/**/*'
  s.swift_versions = ['5.5']
  s.public_header_files = 'ios/RNSentry.h', 'ios/RNSentrySDK.h', 'ios/RNSentryStart.h', 'ios/RNSentryVersion.h', 'ios/RNSentryBreadcrumb.h', 'ios/RNSentryReplay.h', 'ios/RNSentryReplayBreadcrumbConverter.h', 'ios/Replay/RNSentryReplayMask.h', 'ios/Replay/RNSentryReplayUnmask.h', 'ios/RNSentryTimeToDisplay.h'

  s.compiler_flags = other_cflags

  pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES'
  }

  sentry_cocoa_version = '9.37.1'

  # Consume sentry-cocoa as a prebuilt `Sentry.xcframework` by default.
  #
  # The xcframework is downloaded from sentry-cocoa's GitHub Release,
  # SHA256-verified, and cached under `~/Library/Caches/sentry-react-native/
  # xcframeworks/<version>/` (override with `SENTRY_XCFRAMEWORK_CACHE_DIR`).
  # Slice paths are then wired into the pod and app target via
  # `FRAMEWORK_SEARCH_PATHS` below. Consuming the xcframework this way
  # avoids compiling sentry-cocoa from source (fast install) and
  # sidesteps the Xcode 16/26 archive bug that affects the same
  # xcframework when consumed through Xcode's SPM integration
  # (`Signatures/*.signature` collision during archive).
  #
  # Set `SENTRY_USE_XCFRAMEWORK=0` to fall back to the source-built
  # `Sentry` CocoaPod. This fallback is unavailable for sentry-cocoa
  # >= 9.20.0: upstream deleted `Sentry.podspec` and dropped the
  # `cocoapods` publishing target in that release, so 9.19.1 is the last
  # version on the CocoaPods trunk. Opting out therefore raises below
  # with an explanation rather than letting CocoaPods fail with an
  # opaque "None of your spec sources contain a spec satisfying the
  # dependency: `Sentry (= x.y.z)`".
  #
  # `SENTRY_USE_SPM` was the name in earlier drafts of this PR; honor it as a
  # deprecated alias so CI or local envs still exporting `SENTRY_USE_SPM=0`
  # don't silently take the new xcframework path.
  env_use_xcframework = ENV['SENTRY_USE_XCFRAMEWORK']
  if env_use_xcframework.nil? && !ENV['SENTRY_USE_SPM'].nil?
    Pod::UI.warn '[Sentry] SENTRY_USE_SPM is deprecated; use SENTRY_USE_XCFRAMEWORK instead.' if defined?(Pod::UI)
    env_use_xcframework = ENV['SENTRY_USE_SPM']
  end
  use_xcframework = case env_use_xcframework
                    when '0' then false
                    else true
                    end

  if use_xcframework
    sentry_xcframework_dir = ensure_sentry_xcframework(sentry_cocoa_version, 'Sentry')

    # We deliberately do NOT set `s.vendored_frameworks` even though the
    # xcframework is downloaded and referenced below. CocoaPods doesn't
    # stage vendored xcframeworks for `path:` (development) pods anyway
    # — it did nothing for us functionally — and pointing it at a path
    # inside `node_modules/@sentry/react-native/ios/Vendor/` used to be
    # actively harmful, because that path only existed when the SDK was
    # cached into the package directory (broken under pnpm's isolated
    # store / Yarn PnP where node_modules is read-only). Framework
    # linking still happens: `@import Sentry;` in RNSentry.mm + user
    # code triggers clang's `-fmodules-autolink`, which emits the
    # `-framework Sentry` linker directive automatically once the
    # module is discovered via `FRAMEWORK_SEARCH_PATHS` below.

    # Xcode's `-F <dir>` doesn't descend into `.xcframework` bundles — it
    # looks for `Sentry.framework` directly at the given path. Point a
    # separate framework search path at each slice, gated by the matching
    # SDK selector so `#import <Sentry/…>` resolves against exactly one
    # slice per build. An unconditional search-path list would let Xcode's
    # Swift module precompiler stumble into a slice for a different arch
    # and fail with "unsupported Swift architecture".
    #
    # We hardcode the slice → SDK map in `SENTRY_XCFRAMEWORK_SLICES_BY_SDK`
    # (see `sentry_utils.rb`) rather than scanning the extracted bundle —
    # sentry-cocoa's `Sentry.xcframework` layout is stable across releases.
    # Add a slice there if a future release ships one.
    #
    # Reference the xcframework through a `Pods/sentry-xcframeworks/…`
    # symlink so the search paths are machine-independent (see
    # `stage_sentry_xcframework_in_pods`) — the values below feed the
    # `RNSentry` SPEC CHECKSUM in `Podfile.lock`, so an absolute
    # `~/Library/Caches/…` path here made the lockfile churn between
    # machines (#6467). `${PODS_TARGET_SRCROOT}` can't be used instead: it
    # is only defined in per-pod xcconfigs, not in aggregate/user-target
    # xcconfigs, and a `${PODS_ROOT}`-relative path to node_modules works
    # for one Podfile layout but breaks for another (e.g. the RN sample
    # apps put node_modules at a different depth from RNSentryCocoaTester).
    # When the link can't be staged — or the podspec is evaluated outside a
    # `pod install`, where `$(PODS_ROOT)` would point at an unrelated
    # sandbox — fall back to the absolute pod-install-time path: functional,
    # but with a machine-specific checksum.
    sentry_xcframework_ref =
      stage_sentry_xcframework_in_pods(sentry_xcframework_dir, sentry_cocoa_version, 'Sentry') ||
      sentry_xcframework_dir

    # No `maccatalyst` Xcode SDK exists: Catalyst builds under `[sdk=macosx*]`
    # with `IS_MACCATALYST=YES`, so a `[sdk=maccatalyst*]` selector never matches
    # and `[sdk=macosx*]` alone would hand Catalyst the AppKit slice (#6755). Fold
    # both slices under `[sdk=macosx*]`, picking one via nested `$(IS_MACCATALYST)`.
    sentry_macos_slice_vars = {
      'SENTRY_MACOS_SLICE_NO'  => SENTRY_XCFRAMEWORK_SLICES_BY_SDK.fetch('macosx').first,
      'SENTRY_MACOS_SLICE_YES' => SENTRY_XCFRAMEWORK_SLICES_BY_SDK.fetch('maccatalyst').first,
      'SENTRY_MACOS_SLICE'     => '$(SENTRY_MACOS_SLICE_$(IS_MACCATALYST))',
    }
    sentry_slice_refs_by_sdk = SENTRY_XCFRAMEWORK_SLICES_BY_SDK.each_with_object({}) do |(sdk, slice_ids), acc|
      next if sdk == 'maccatalyst' # folded into `macosx` via `$(IS_MACCATALYST)`
      acc[sdk] = sdk == 'macosx' ? ['$(SENTRY_MACOS_SLICE)'] : slice_ids
    end

    # Carry the SDK-conditional value on a Sentry-private var and reference it from the plain build setting.
    xcframework_search_paths = sentry_slice_refs_by_sdk.each_with_object({}) do |(sdk, slice_ids), acc|
      paths = slice_ids.map { |slice| %("#{File.join(sentry_xcframework_ref, slice)}") }
      acc["SENTRY_FRAMEWORK_SEARCH_PATHS[sdk=#{sdk}*]"] = paths.join(' ')
    end
    xcframework_search_paths['FRAMEWORK_SEARCH_PATHS'] = '$(inherited) $(SENTRY_FRAMEWORK_SEARCH_PATHS)'
    # The `SENTRY_MACOS_SLICE*` helper vars must sit in every xcconfig that
    # references `$(SENTRY_MACOS_SLICE)`, so ride them on the search-path hash
    # that's merged into both the pod and user target configs below.
    xcframework_search_paths.merge!(sentry_macos_slice_vars)

    # Force-load the Sentry static archive so its ObjC category methods survive
    # linking. We link Sentry statically with no whole-archive flag, so symbols
    # reachable only through an ObjC category (what a Swift `@objc extension`
    # compiles to, e.g. `SentryReplayNetworkDetails+Capture` in sentry-cocoa
    # 9.25/9.26, #6609) or through Swift-only metadata get dead-stripped and
    # crash at runtime with "unrecognized selector" — the consumer's job to fix
    # at link time, per Apple QA1490
    # (https://developer.apple.com/library/archive/qa/qa1490/_index.html).
    # `-force_load` beats `-ObjC`/`-all_load`: it is scoped to Sentry and also
    # keeps Swift-only metadata, guarding against future strippable upstream
    # changes, not just today's category.
    #
    # The flag must ride whichever target's link does the stripping, which
    # depends on linkage: static libs (the default) absorb Sentry into the app
    # binary → app link → `user_target_xcconfig`; `:linkage => :dynamic` absorbs
    # it into the RNSentry dylib → that link → `pod_target_xcconfig`. Never
    # both, or a second copy of Sentry lands in the app. Detected via
    # `ENV['USE_FRAMEWORKS']`.
    # Private var + plain `OTHER_LDFLAGS`, per the merge note at the search paths.
    force_load_flags = sentry_slice_refs_by_sdk.each_with_object({}) do |(sdk, slice_ids), acc|
      loads = slice_ids.map do |slice|
        %(-force_load "#{File.join(sentry_xcframework_ref, slice, 'Sentry.framework', 'Sentry')}")
      end
      acc["SENTRY_FORCE_LOAD_LDFLAGS[sdk=#{sdk}*]"] = loads.join(' ')
    end
    force_load_flags['OTHER_LDFLAGS'] = '$(inherited) $(SENTRY_FORCE_LOAD_LDFLAGS)'

    pod_target_xcconfig.merge!(xcframework_search_paths)
    user_target_xcconfig = xcframework_search_paths.dup
    if ENV['USE_FRAMEWORKS'] == 'dynamic'
      pod_target_xcconfig.merge!(force_load_flags)
    else
      user_target_xcconfig.merge!(force_load_flags)
    end
    s.user_target_xcconfig = user_target_xcconfig
  else
    raise <<~MSG
      [Sentry] SENTRY_USE_XCFRAMEWORK=0 is no longer supported.

      sentry-cocoa stopped publishing to the CocoaPods trunk in 9.20.0
      (`Sentry.podspec` was removed upstream), so `pod 'Sentry', '#{sentry_cocoa_version}'`
      cannot resolve — 9.19.1 is the last version available there.

      Unset SENTRY_USE_XCFRAMEWORK to use the prebuilt `Sentry.xcframework`.
      For builds without network access to GitHub Releases, pre-populate the
      cache on a machine that has access and point the build at it with
      SENTRY_XCFRAMEWORK_CACHE_DIR.
    MSG
  end

  # Assign before `install_modules_dependencies` so it can merge its
  # RN-specific settings on top. Assigning after would clobber those and
  # break header resolution across the pod.
  s.pod_target_xcconfig = pod_target_xcconfig

  if defined? install_modules_dependencies
    # Default React Native dependencies for 0.71 and above (new and legacy architecture)
    install_modules_dependencies(s)
    # React Native 0.89.1 adds `React-FabricImage`, which doesn't define a
    # module. CocoaPods won't link a Swift pod against it as a static
    # library, so `pod install` fails when React Native builds from source
    # without frameworks. RNSentry includes no `React-FabricImage` header.
    s.attributes_hash['dependencies']&.delete('React-FabricImage')
  else
    s.dependency 'React-Core'

    if is_new_arch_enabled then
      # New Architecture on React Native 0.70 and older
      pod_target_xcconfig.merge!({
          "HEADER_SEARCH_PATHS" => "\"$(PODS_ROOT)/boost\"",
          "CLANG_CXX_LANGUAGE_STANDARD" => "c++17"
      })
      # `install_modules_dependencies` is not defined on RN < 0.71 so re-assigning
      # here is safe — nothing else has written to `s.pod_target_xcconfig` yet.
      s.pod_target_xcconfig = pod_target_xcconfig

      s.dependency "React-RCTFabric" # Required for Fabric Components (like RCTViewComponentView)
      s.dependency "React-Codegen"
      s.dependency "RCT-Folly"
      s.dependency "RCTRequired"
      s.dependency "RCTTypeSafety"
      s.dependency "ReactCommon/turbomodule/core"
    end
  end

  # Only `hermes-engine`: it provides `<hermes/hermes.h>`. Depending on
  # `React-hermes` breaks `pod install` on RN < 0.79, where it doesn't
  # define a module and RNSentry is a Swift pod.
  if is_using_hermes then
    s.dependency 'hermes-engine'
  end
end
