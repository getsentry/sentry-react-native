#import "RNSentryStart.h"
#import "RNSentryExperimentalOptions.h"
#import "RNSentryReplay.h"
#import "RNSentryStart+Private.h"
#import "RNSentryVersion.h"

// `postDidBecomeActiveNotification` below references `UIApplication`/`NSApplication`
// directly. On iOS/tvOS these types were pulled in transitively, but visionOS's
// stricter module compilation requires the owning framework to be imported before
// use. Import it explicitly, mirroring the platform guard at the usage site.
#if TARGET_OS_IPHONE || TARGET_OS_MACCATALYST
#    import <UIKit/UIKit.h>
#else
#    import <AppKit/AppKit.h>
#endif

#import "RNSentrySwiftBridge.h"
#import <Sentry/Sentry.h>
@import Sentry;

// The configureOptions callback of the last native start. It is not part of the JS options, so a
// start requested from JS has to apply it again.
static void (^nativeConfigureOptions)(SentryOptions *options);

@implementation RNSentryStart

+ (void)setConfigureOptions:(void (^)(SentryOptions *options))configureOptions
{
    @synchronized([RNSentryStart class]) {
        nativeConfigureOptions = [configureOptions copy];
    }
}

+ (void)startWithOptions:(NSDictionary *_Nonnull)javascriptOptions
                   error:(NSError *_Nullable *_Nullable)errorPointer
{
    SentryOptions *options = [self createOptionsWithDictionary:javascriptOptions
                                                         error:errorPointer];
    if (options == nil) {
        // Parsing failed (e.g. invalid DSN) and set `*errorPointer`. Return early so
        // the caller can reject; starting with nil options crashes the native SDK.
        return;
    }
    [self updateWithReactDefaults:options];
    [self updateWithConfigureOptions:options];
    [self updateWithReactFinals:options];
    NSString *jsSdkVersion = nil;
    id jsSdkVersionValue = javascriptOptions[@"sdkVersion"];
    if ([jsSdkVersionValue isKindOfClass:[NSString class]]) {
        jsSdkVersion = jsSdkVersionValue;
    }
    [self startWithOptions:options jsSdkVersion:jsSdkVersion];
}

+ (void)startWithOptions:(SentryOptions *)options NS_SWIFT_NAME(start(options:))
{
    [self startWithOptions:options jsSdkVersion:nil];
}

+ (void)startWithOptions:(SentryOptions *)options jsSdkVersion:(NSString *_Nullable)jsSdkVersion
{
    NSString *sdkVersion = [RNSentryInternal sdkVersionString];
    [RNSentryInternal setSdkName:NATIVE_SDK_NAME version:sdkVersion];
    [RNSentryInternal addSdkPackage:REACT_NATIVE_SDK_PACKAGE_NAME
                            version:REACT_NATIVE_SDK_PACKAGE_VERSION];

    if (jsSdkVersion != nil && ![jsSdkVersion isEqualToString:REACT_NATIVE_SDK_PACKAGE_VERSION]) {
        NSString *otaPackageName = [REACT_NATIVE_SDK_PACKAGE_NAME stringByAppendingString:@":ota"];
        [RNSentryInternal addSdkPackage:otaPackageName version:jsSdkVersion];
    }

    [SentrySDK startWithOptions:options];

#if SENTRY_TARGET_REPLAY_SUPPORTED
    // Replay can start manually with both sample rates at 0, so always register the RN classes.
    [RNSentryReplay postInit];
#endif

    [self postDidBecomeActiveNotification];
}

+ (SentryOptions *_Nullable)createOptionsWithDictionary:(NSDictionary *_Nonnull)options
                                                  error:(NSError *_Nonnull *_Nonnull)errorPointer
{
    NSMutableDictionary *mutableOptions = [options mutableCopy];

    // `webViewTracing` is applied in JS by the WebView wrapper of the Metro config. Cocoa would
    // otherwise turn on its own automatic WebView propagation, which injects a second script into
    // the same pages. Also covers native init from `sentry.options.json`.
    [mutableOptions removeObjectForKey:@"webViewTracing"];

#if SENTRY_TARGET_REPLAY_SUPPORTED
    [RNSentryReplay updateOptions:mutableOptions];
#endif

    SentryOptions *sentryOptions = [RNSentryInternal optionsFromDictionary:mutableOptions
                                                                     error:errorPointer];
    if (*errorPointer != nil) {
        return nil;
    }

#if SENTRY_HAS_UIKIT
    NSDictionary *screenshotDict = mutableOptions[@"screenshot"];
    if ([screenshotDict isKindOfClass:[NSDictionary class]]) {
        id maskAllText = screenshotDict[@"maskAllText"];
        if ([maskAllText isKindOfClass:[NSNumber class]]) {
            sentryOptions.screenshot.maskAllText = [maskAllText boolValue];
        }
        id maskAllImages = screenshotDict[@"maskAllImages"];
        if ([maskAllImages isKindOfClass:[NSNumber class]]) {
            sentryOptions.screenshot.maskAllImages = [maskAllImages boolValue];
        }
        id maskedViewClasses = screenshotDict[@"maskedViewClasses"];
        if ([maskedViewClasses isKindOfClass:[NSArray class]]) {
            NSMutableArray *classes = [NSMutableArray array];
            for (id className in maskedViewClasses) {
                if ([className isKindOfClass:[NSString class]]) {
                    Class cls = NSClassFromString(className);
                    if (cls != nil) {
                        [classes addObject:cls];
                    }
                }
            }
            sentryOptions.screenshot.maskedViewClasses = classes;
        }
        id unmaskedViewClasses = screenshotDict[@"unmaskedViewClasses"];
        if ([unmaskedViewClasses isKindOfClass:[NSArray class]]) {
            NSMutableArray *classes = [NSMutableArray array];
            for (id className in unmaskedViewClasses) {
                if ([className isKindOfClass:[NSString class]]) {
                    Class cls = NSClassFromString(className);
                    if (cls != nil) {
                        [classes addObject:cls];
                    }
                }
            }
            sentryOptions.screenshot.unmaskedViewClasses = classes;
        }
    }

    // Honor <Sentry.Mask> in error screenshots, the same as in Session Replay. The native SDK only
    // lets hybrid SDKs set the mask container class on the replay photographer, so register it as
    // a masked view class instead: the wrapper's whole frame is masked, covering its children.
    // <Sentry.Unmask> needs a container class (children are unmasked), which isn't available yet.
#    if SENTRY_TARGET_REPLAY_SUPPORTED
    Class maskClass = [RNSentryReplay getMaskClass];
    if (![sentryOptions.screenshot.maskedViewClasses containsObject:maskClass]) {
        sentryOptions.screenshot.maskedViewClasses =
            [sentryOptions.screenshot.maskedViewClasses arrayByAddingObject:maskClass];
    }
#    endif
#endif

    // Exclude Dev Server and Sentry Dsn request from Breadcrumbs
    NSString *dsn = [self getURLFromDSN:[mutableOptions valueForKey:@"dsn"]];
    // devServerUrl is resolved by the JS layer on auto-init; for init from an options file it comes
    // from the options instead (JS isn't available here to resolve it).
    NSString *devServerUrl = [mutableOptions valueForKey:@"devServerUrl"];
    sentryOptions.beforeBreadcrumb
        = ^SentryBreadcrumb *_Nullable(SentryBreadcrumb *_Nonnull breadcrumb)
    {
        NSString *url = breadcrumb.data[@"url"] ?: @"";

        if ([@"http" isEqualToString:breadcrumb.type]
            && ((dsn != nil && [url hasPrefix:dsn])
                || (devServerUrl != nil && [url hasPrefix:devServerUrl]))) {
            return nil;
        }
        return breadcrumb;
    };

    // JS options.enableNativeCrashHandling equals to native options.enableCrashHandler
    if ([mutableOptions valueForKey:@"enableNativeCrashHandling"] != nil) {
        BOOL enableNativeCrashHandling = [mutableOptions[@"enableNativeCrashHandling"] boolValue];

        if (!enableNativeCrashHandling) {
            sentryOptions.enableCrashHandler = NO;
        }
    }

    // Set spotlight option
    if ([mutableOptions valueForKey:@"spotlight"] != nil) {
        id spotlightValue = [mutableOptions valueForKey:@"spotlight"];
        if ([spotlightValue isKindOfClass:[NSString class]]) {
            NSLog(@"Using Spotlight on address: %@", spotlightValue);
            sentryOptions.enableSpotlight = true;
            sentryOptions.spotlightUrl = spotlightValue;
        } else if ([spotlightValue isKindOfClass:[NSNumber class]]) {
            sentryOptions.enableSpotlight = [spotlightValue boolValue];
            // defaultSidecarUrl is resolved by the JS layer on auto-init; for init from an options
            // file it comes from the options instead.
            id defaultSpotlightUrl = [mutableOptions valueForKey:@"defaultSidecarUrl"];
            if (defaultSpotlightUrl != nil) {
                sentryOptions.spotlightUrl = defaultSpotlightUrl;
            }
        }
    }

    // Configure experimental options from _experiments
    NSDictionary *experiments = mutableOptions[@"_experiments"];
    if (experiments != nil && [experiments isKindOfClass:[NSDictionary class]]) {
        BOOL enableUnhandledCPPExceptions =
            [experiments[@"enableUnhandledCPPExceptionsV2"] boolValue];
        [RNSentryExperimentalOptions setEnableUnhandledCPPExceptionsV2:enableUnhandledCPPExceptions
                                                         sentryOptions:sentryOptions];

        BOOL enableWatchdogTerminationsV2 =
            [experiments[@"enableWatchdogTerminationsV2"] boolValue];
        [RNSentryExperimentalOptions setEnableWatchdogTerminationsV2:enableWatchdogTerminationsV2
                                                       sentryOptions:sentryOptions];

        // Configure iOS UI Profiling
        NSDictionary *profilingOptions = experiments[@"profilingOptions"];
        if (profilingOptions != nil && [profilingOptions isKindOfClass:[NSDictionary class]]) {
            [RNSentryExperimentalOptions configureProfilingWithOptions:profilingOptions
                                                         sentryOptions:sentryOptions];
        }
    }

    // Set strict trace continuation options
    if ([mutableOptions valueForKey:@"strictTraceContinuation"] != nil) {
        sentryOptions.strictTraceContinuation =
            [mutableOptions[@"strictTraceContinuation"] boolValue];
    }
    if ([mutableOptions valueForKey:@"orgId"] != nil) {
        id orgIdValue = [mutableOptions valueForKey:@"orgId"];
        if ([orgIdValue isKindOfClass:[NSString class]]) {
            sentryOptions.orgId = orgIdValue;
        } else if ([orgIdValue isKindOfClass:[NSNumber class]]) {
            sentryOptions.orgId = [orgIdValue stringValue];
        }
    }

    // JS `shutdownTimeout` is in milliseconds (matching Android's `setShutdownTimeoutMillis`),
    // while Cocoa's `shutdownTimeInterval` is an NSTimeInterval in seconds. The Cocoa dictionary
    // parser only reads `shutdownTimeInterval`, so without this mapping the JS option is ignored on
    // iOS and the native default is always used.
    id shutdownTimeoutValue = [mutableOptions valueForKey:@"shutdownTimeout"];
    if ([shutdownTimeoutValue isKindOfClass:[NSNumber class]]) {
        sentryOptions.shutdownTimeInterval = [shutdownTimeoutValue doubleValue] / 1000.0;
    }

    return sentryOptions;
}

/**
 * This function updates the options with RNSentry defaults. These default can be
 * overwritten by users during manual native initialization.
 */
+ (void)updateWithReactDefaults:(SentryOptions *)options
{
    // Failed requests are captured only in JS to avoid duplicates
    options.enableCaptureFailedRequests = NO;

    // Tracing is only enabled in JS to avoid duplicate navigation spans
    options.tracesSampleRate = nil;
    options.tracesSampler = nil;
    // Note: enableTracing property is deprecated in Sentry Cocoa SDK v7
    // Tracing is disabled by setting tracesSampleRate and tracesSampler to nil
}

/**
 * This function applies the configureOptions callback of the last manual native initialization, if
 * there was one, to the options of a start requested from JS.
 */
+ (void)updateWithConfigureOptions:(SentryOptions *)options
{
    void (^configureOptions)(SentryOptions *options);
    @synchronized([RNSentryStart class]) {
        configureOptions = nativeConfigureOptions;
    }
    if (configureOptions == nil) {
        return;
    }

    // The JS options carry a beforeSend of RNSentry (duplicate JS errors, ignoreErrors). The
    // callback gets the options without it, as during the manual native initialization, and the
    // beforeSend it sets runs after the one of RNSentry.
    SentryBeforeSendEventCallback reactBeforeSend = options.beforeSend;
    options.beforeSend = nil;
    configureOptions(options);
    SentryBeforeSendEventCallback userBeforeSend = options.beforeSend;
    if (reactBeforeSend == nil) {
        return;
    }
    options.beforeSend = ^SentryEvent *(SentryEvent *event) {
        SentryEvent *reactEvent = reactBeforeSend(event);
        if (reactEvent == nil || userBeforeSend == nil) {
            return reactEvent;
        }
        return userBeforeSend(reactEvent);
    };
}

/**
 * This function updates options with changes RNSentry users should not change
 * and so this is applied after the configureOptions callback during manual native initialization.
 */
+ (void)updateWithReactFinals:(SentryOptions *)options
{
    SentryBeforeSendEventCallback userBeforeSend = options.beforeSend;
    options.beforeSend = ^SentryEvent *(SentryEvent *event) {
        // Unhandled JS Exception are processed by the SDK on JS layer
        // To avoid duplicates we drop them in the native SDKs
        if (nil != event.exceptions.firstObject.type &&
            [event.exceptions.firstObject.type rangeOfString:@"Unhandled JS Exception"].location
                != NSNotFound) {
            return nil;
        }

        for (SentryException *exception in event.exceptions) {
            if (nil != exception.value &&
                [exception.value rangeOfString:@"ExceptionsManager.reportException"].location
                    != NSNotFound) {
                return nil;
            }
        }

        [self setEventOriginTag:event];
        if (userBeforeSend == nil) {
            return event;
        } else {
            return userBeforeSend(event);
        }
    };

    // App Start Hybrid mode doesn't wait for didFinishLaunchNotification and the
    // didBecomeVisibleNotification as they will be missed when auto initializing from JS
    // App Start measurements are created right after the tracking starts
    RNSentryInternal.appStartMeasurementHybridSDKMode = options.enableAutoPerformanceTracing;
#if TARGET_OS_IPHONE || TARGET_OS_MACCATALYST
    // Frames Tracking Hybrid Mode ensures tracking
    // is enabled without tracing enabled in the native SDK
    RNSentryInternal.framesTrackingMeasurementHybridSDKMode = options.enableAutoPerformanceTracing;
#endif
}

+ (void)setEventOriginTag:(SentryEvent *)event
{
    if (event.sdk != nil) {
        NSString *sdkName = event.sdk[@"name"];

        // If the event is from react native, it gets set
        // there and we do not handle it here.
        if ([sdkName isEqual:NATIVE_SDK_NAME]) {
            [self setEventEnvironmentTag:event origin:@"ios" environment:@"native"];
        }
    }
}

+ (void)setEventEnvironmentTag:(SentryEvent *)event
                        origin:(NSString *)origin
                   environment:(NSString *)environment
{
    NSMutableDictionary *newTags = [NSMutableDictionary new];

    if (nil != event.tags && [event.tags count] > 0) {
        [newTags addEntriesFromDictionary:event.tags];
    }
    if (nil != origin) {
        [newTags setValue:origin forKey:@"event.origin"];
    }
    if (nil != environment) {
        [newTags setValue:environment forKey:@"event.environment"];
    }

    event.tags = newTags;
}

+ (NSString *_Nullable)getURLFromDSN:(NSString *)dsn
{
    // The options file may contain `"dsn": null`, which arrives here as NSNull.
    if (![dsn isKindOfClass:[NSString class]]) {
        return nil;
    }
    NSURL *url = [NSURL URLWithString:dsn];
    if (!url) {
        return nil;
    }
    return [NSString stringWithFormat:@"%@://%@", url.scheme, url.host];
}

static bool sentHybridSdkDidBecomeActive = NO;

+ (void)postDidBecomeActiveNotification
{
#if TARGET_OS_IPHONE || TARGET_OS_MACCATALYST
    BOOL appIsActive =
        [[UIApplication sharedApplication] applicationState] == UIApplicationStateActive;
#else
    BOOL appIsActive = [[NSApplication sharedApplication] isActive];
#endif

    // If the app is active/in foreground, and we have not sent the SentryHybridSdkDidBecomeActive
    // notification, send it.
    if (appIsActive && !sentHybridSdkDidBecomeActive
        && (RNSentryInternal.options.enableAutoSessionTracking
            || RNSentryInternal.options.enableWatchdogTerminationTracking)) {
        // Updates Native App State Manager
        // https://github.com/getsentry/sentry-cocoa/blob/888a145b144b8077e03151a886520f332e47e297/Sources/Sentry/SentryAppStateManager.m#L136
        // Triggers Session Tracker
        // https://github.com/getsentry/sentry-cocoa/blob/888a145b144b8077e03151a886520f332e47e297/Sources/Sentry/SentrySessionTracker.m#L144
        [[NSNotificationCenter defaultCenter] postNotificationName:@"SentryHybridSdkDidBecomeActive"
                                                            object:nil];

        sentHybridSdkDidBecomeActive = true;
    }
}

@end
