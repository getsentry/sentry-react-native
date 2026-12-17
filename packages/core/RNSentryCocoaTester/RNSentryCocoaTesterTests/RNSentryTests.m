#import "RNSentryTests.h"
#import "RNSentry+Test.h"
#import "RNSentryReplay.h"
#import "RNSentryStart+Test.h"
#import "SentrySDKWrapper.h"
#import <OCMock/OCMock.h>
#import <RNSentry/RNSentry.h>
#import <Sentry/SentryProfilingConditionals.h>
#import <UIKit/UIKit.h>
#import <XCTest/XCTest.h>
@import RNSentry.Swift;
@import Sentry;

@interface RNSentryInitNativeSdkTests : XCTestCase

@end

@implementation RNSentryInitNativeSdkTests

- (void)testEventFromSentryCocoaReactNativeHasOriginAndEnvironmentTags
{
    RNSentry *rnSentry = [[RNSentry alloc] init];
    SentryEvent *testEvent = [[SentryEvent alloc] init];
    testEvent.sdk = @{
        @"name" : @"sentry.cocoa.react-native",
    };

    [rnSentry setEventOriginTag:testEvent];

    XCTAssertEqual(testEvent.tags[@"event.origin"], @"ios");
    XCTAssertEqual(testEvent.tags[@"event.environment"], @"native");
}

- (void)testEventFromSentryReactNativeOriginAndEnvironmentTagsAreOverwritten
{
    RNSentry *rnSentry = [[RNSentry alloc] init];
    SentryEvent *testEvent = [[SentryEvent alloc] init];
    testEvent.sdk = @{
        @"name" : @"sentry.cocoa.react-native",
    };
    testEvent.tags = @{
        @"event.origin" : @"testEventOriginTag",
        @"event.environment" : @"testEventEnvironmentTag",
    };

    [rnSentry setEventOriginTag:testEvent];

    XCTAssertEqual(testEvent.tags[@"event.origin"], @"ios");
    XCTAssertEqual(testEvent.tags[@"event.environment"], @"native");
}

void (^expectRejecterNotCalled)(NSString *, NSString *, NSError *)
    = ^(NSString *code, NSString *message, NSError *error) {
          @throw [NSException exceptionWithName:@"Promise Rejector should not be called."
                                         reason:nil
                                       userInfo:nil];
      };

uint64_t MOCKED_SYMBOL_ADDRESS = 123;
char const *MOCKED_SYMBOL_NAME = "symbolicatedname";

int
sucessfulSymbolicate(const void *, Dl_info *info)
{
    info->dli_saddr = (void *)MOCKED_SYMBOL_ADDRESS;
    info->dli_sname = MOCKED_SYMBOL_NAME;
    return 1;
}

- (void)prepareNativeFrameMocksWithLocalSymbolication:(BOOL)debug
{
    id sentrySDKWrapperMock = OCMClassMock([SentrySDKWrapper class]);
    OCMStub(ClassMethod([sentrySDKWrapperMock debug])).andReturn(debug);

    id sentryDependencyContainerMock = OCMClassMock([SentryDependencyContainer class]);
    OCMStub(ClassMethod([sentryDependencyContainerMock sharedInstance]))
        .andReturn(sentryDependencyContainerMock);

    id sentryBinaryImageInfoMockOne = OCMClassMock([SentryBinaryImageInfo class]);
    OCMStub([(SentryBinaryImageInfo *)sentryBinaryImageInfoMockOne address])
        .andReturn([@112233 unsignedLongLongValue]);
    OCMStub([sentryBinaryImageInfoMockOne name]).andReturn(@"testnameone");

    id sentryBinaryImageInfoMockTwo = OCMClassMock([SentryBinaryImageInfo class]);
    OCMStub([(SentryBinaryImageInfo *)sentryBinaryImageInfoMockTwo address])
        .andReturn([@112233 unsignedLongLongValue]);
    OCMStub([sentryBinaryImageInfoMockTwo name]).andReturn(@"testnametwo");

    id sentryBinaryImageCacheMock = OCMClassMock([SentryBinaryImageCache class]);
    OCMStub([(SentryDependencyContainer *)sentryDependencyContainerMock binaryImageCache])
        .andReturn(sentryBinaryImageCacheMock);
    OCMStub([sentryBinaryImageCacheMock imageByAddress:[@123 unsignedLongLongValue]])
        .andReturn(sentryBinaryImageInfoMockOne);
    OCMStub([sentryBinaryImageCacheMock imageByAddress:[@456 unsignedLongLongValue]])
        .andReturn(sentryBinaryImageInfoMockTwo);

    SentryDebugMeta *sentryDebugImage = [[SentryDebugMeta alloc] init];
    sentryDebugImage.debugID = @"mockdebugid";
    sentryDebugImage.type = @"macho";
    sentryDebugImage.imageAddress = @"0x000000000001b669";

    id sentryDebugImageProviderMock = OCMClassMock([SentryDebugImageProvider class]);
    OCMStub(
        [sentryDebugImageProviderMock
            getDebugImagesForImageAddressesFromCache:[NSSet setWithObject:@"0x000000000001b669"]])
        .andReturn(@[ sentryDebugImage ]);

    OCMStub([sentryDependencyContainerMock debugImageProvider])
        .andReturn(sentryDebugImageProviderMock);
}

- (void)testFetchNativeStackFramesByInstructionsServerSymbolication
{
    [self prepareNativeFrameMocksWithLocalSymbolication:NO];
    RNSentry *rnSentry = [[RNSentry alloc] init];
    NSDictionary *actual = [rnSentry fetchNativeStackFramesBy:@[ @123, @456 ]
                                                  symbolicate:sucessfulSymbolicate];

    NSDictionary *expected = @{
        @"debugMetaImages" : @[
            @{
                @"debug_id" : @"mockdebugid",
                @"type" : @"macho",
                @"image_addr" : @"0x000000000001b669",
            },
        ],
        @"frames" : @[
            @{
                @"package" : @"testnameone",
                @"in_app" : @NO,
                @"platform" : @"cocoa",
                @"instruction_addr" : @"0x000000000000007b", // 123
                @"image_addr" : @"0x000000000001b669", // 112233
            },
            @{
                @"package" : @"testnametwo",
                @"in_app" : @NO,
                @"platform" : @"cocoa",
                @"instruction_addr" : @"0x00000000000001c8", // 456
                @"image_addr" : @"0x000000000001b669", // 445566
            },
        ],
    };
    XCTAssertTrue([actual isEqualToDictionary:expected]);
}

- (void)testFetchNativeStackFramesByInstructionsOnDeviceSymbolication
{
    [self prepareNativeFrameMocksWithLocalSymbolication:YES];
    RNSentry *rnSentry = [[RNSentry alloc] init];
    NSDictionary *actual = [rnSentry fetchNativeStackFramesBy:@[ @123, @456 ]
                                                  symbolicate:sucessfulSymbolicate];

    NSDictionary *expected = @{
        @"frames" : @[
            @{
                @"function" : @"symbolicatedname",
                @"package" : @"testnameone",
                @"in_app" : @NO,
                @"platform" : @"cocoa",
                @"symbol_addr" : @"0x000000000000007b", // 123
                @"instruction_addr" : @"0x000000000000007b", // 123
                @"image_addr" : @"0x000000000001b669", // 112233
            },
            @{
                @"function" : @"symbolicatedname",
                @"package" : @"testnametwo",
                @"in_app" : @NO,
                @"platform" : @"cocoa",
                @"symbol_addr" : @"0x000000000000007b", // 123
                @"instruction_addr" : @"0x00000000000001c8", // 456
                @"image_addr" : @"0x000000000001b669", // 445566
            },
        ],
    };
    XCTAssertTrue([actual isEqualToDictionary:expected]);
}

- (void)testCreateUserWithGeoDataCreatesSentryGeoObject
{
    NSDictionary *userKeys = @{
        @"id" : @"123",
        @"email" : @"test@example.com",
        @"username" : @"testuser",
        @"geo" :
            @ { @"city" : @"San Francisco", @"country_code" : @"US", @"region" : @"California" }
    };

    NSDictionary *userDataKeys = @{ @"customField" : @"customValue" };

    SentryUser *user = [RNSentry userFrom:userKeys otherUserKeys:userDataKeys];

    XCTAssertNotNil(user, @"User should not be nil");
    XCTAssertEqual(user.userId, @"123", @"User ID should match");
    XCTAssertEqual(user.email, @"test@example.com", @"Email should match");
    XCTAssertEqual(user.username, @"testuser", @"Username should match");

    // Test that geo data is properly converted to SentryGeo object
    XCTAssertNotNil(user.geo, @"Geo should not be nil");
    XCTAssertTrue([user.geo isKindOfClass:[SentryGeo class]], @"Geo should be SentryGeo object");
    XCTAssertEqual(user.geo.city, @"San Francisco", @"City should match");
    XCTAssertEqual(user.geo.countryCode, @"US", @"Country code should match");
    XCTAssertEqual(user.geo.region, @"California", @"Region should match");

    // Test that custom data is preserved
    XCTAssertNotNil(user.data, @"User data should not be nil");
    XCTAssertEqual(user.data[@"customField"], @"customValue", @"Custom field should be preserved");
}

- (void)testCreateUserWithPartialGeoDataCreatesSentryGeoObject
{
    NSDictionary *userKeys =
        @{ @"id" : @"456", @"geo" : @ { @"city" : @"New York", @"country_code" : @"US" } };

    NSDictionary *userDataKeys = @{ };

    SentryUser *user = [RNSentry userFrom:userKeys otherUserKeys:userDataKeys];

    XCTAssertNotNil(user, @"User should not be nil");
    XCTAssertEqual(user.userId, @"456", @"User ID should match");

    // Test that partial geo data is properly converted to SentryGeo object
    XCTAssertNotNil(user.geo, @"Geo should not be nil");
    XCTAssertTrue([user.geo isKindOfClass:[SentryGeo class]], @"Geo should be SentryGeo object");
    XCTAssertEqual(user.geo.city, @"New York", @"City should match");
    XCTAssertEqual(user.geo.countryCode, @"US", @"Country code should match");
    XCTAssertNil(user.geo.region, @"Region should be nil when not provided");
}

- (void)testCreateUserWithEmptyGeoDataCreatesSentryGeoObject
{
    NSDictionary *userKeys = @{ @"id" : @"789", @"geo" : @ { } };

    NSDictionary *userDataKeys = @{ };

    SentryUser *user = [RNSentry userFrom:userKeys otherUserKeys:userDataKeys];

    XCTAssertNotNil(user, @"User should not be nil");
    XCTAssertEqual(user.userId, @"789", @"User ID should match");

    // Test that empty geo data is properly converted to SentryGeo object
    XCTAssertNotNil(user.geo, @"Geo should not be nil");
    XCTAssertTrue([user.geo isKindOfClass:[SentryGeo class]], @"Geo should be SentryGeo object");
    XCTAssertNil(user.geo.city, @"City should be nil when not provided");
    XCTAssertNil(user.geo.countryCode, @"Country code should be nil when not provided");
    XCTAssertNil(user.geo.region, @"Region should be nil when not provided");
}

- (void)testCreateUserWithoutGeoDataDoesNotCreateGeoObject
{
    NSDictionary *userKeys = @{ @"id" : @"999", @"email" : @"test@example.com" };

    NSDictionary *userDataKeys = @{ };

    SentryUser *user = [RNSentry userFrom:userKeys otherUserKeys:userDataKeys];

    XCTAssertNotNil(user, @"User should not be nil");
    XCTAssertEqual(user.userId, @"999", @"User ID should match");
    XCTAssertEqual(user.email, @"test@example.com", @"Email should match");

    // Test that no geo object is created when geo data is not provided
    XCTAssertNil(user.geo, @"Geo should be nil when not provided");
}

#pragma mark - RNSentryStart Tests

- (void)testStartWithDictionaryRemovesPerformanceProperties
{
    NSError *error = nil;

    NSDictionary *_Nonnull mockedReactNativeDictionary =
        @{ @"dsn" : @"https://abcd@efgh.ingest.sentry.io/123456",
            @"beforeSend" : @"will_be_overwritten",
            @"tracesSampleRate" : @1,
            @"tracesSampler" : ^(SentrySamplingContext *_Nonnull samplingContext) { return @1;
}
, @"enableTracing" : @YES,
}
;
[RNSentryStart startWithOptions:mockedReactNativeDictionary error:&error];
SentryOptions *actualOptions = RNSentryInternal.options;
XCTAssertNotNil(actualOptions, @"Did not create sentry options");
XCTAssertNil(error, @"Should not pass no error");
XCTAssertNotNil(
    actualOptions.beforeSend, @"Before send is overwriten by the native RNSentry implementation");
XCTAssertEqual(
    actualOptions.tracesSampleRate, nil, @"Traces sample rate should not be passed to native");
XCTAssertEqual(actualOptions.tracesSampler, nil, @"Traces sampler should not be passed to native");
// Note: enableTracing property is deprecated in Sentry Cocoa SDK v7
// Tracing is disabled by setting tracesSampleRate and tracesSampler to nil
}

- (void)testStartRunsReplayPostInitWhenSampleRatesAreZero
{
    id replayMock = OCMClassMock([RNSentryReplay class]);
    NSError *error = nil;

    NSDictionary *_Nonnull mockedReactNativeDictionary = @{
        @"dsn" : @"https://abcd@efgh.ingest.sentry.io/123456",
        @"replaysSessionSampleRate" : @0,
        @"replaysOnErrorSampleRate" : @0,
    };
    [RNSentryStart startWithOptions:mockedReactNativeDictionary error:&error];

    XCTAssertNil(error);
    OCMVerify(ClassMethod([replayMock postInit]));
    [replayMock stopMocking];
}

- (void)testStartCaptureFailedRequestsIsDisabled
{
    NSError *error = nil;

    NSDictionary *_Nonnull mockedReactNativeDictionary = @{
        @"dsn" : @"https://abcd@efgh.ingest.sentry.io/123456",
    };
    [RNSentryStart startWithOptions:mockedReactNativeDictionary error:&error];
    SentryOptions *actualOptions = RNSentryInternal.options;

    XCTAssertNotNil(actualOptions, @"Did not create sentry options");
    XCTAssertNil(error, @"Should not pass no error");
    XCTAssertFalse(actualOptions.enableCaptureFailedRequests);
}

- (void)testStartCreateOptionsWithDictionaryNativeCrashHandlingDefault
{
    NSError *error = nil;

    NSDictionary *_Nonnull mockedReactNativeDictionary = @{
        @"dsn" : @"https://abcd@efgh.ingest.sentry.io/123456",
    };
    SentryOptions *actualOptions =
        [RNSentryStart createOptionsWithDictionary:mockedReactNativeDictionary error:&error];
    XCTAssertNotNil(actualOptions, @"Did not create sentry options");
    XCTAssertNil(error, @"Should not pass no error");
    XCTAssertEqual(actualOptions.enableCrashHandler, YES, @"Did not set native crash handling");
}

- (void)testStartCreateOptionsWithDictionaryAutoPerformanceTracingDefault
{
    NSError *error = nil;

    NSDictionary *_Nonnull mockedReactNativeDictionary = @{
        @"dsn" : @"https://abcd@efgh.ingest.sentry.io/123456",
    };
    SentryOptions *actualOptions =
        [RNSentryStart createOptionsWithDictionary:mockedReactNativeDictionary error:&error];
    XCTAssertNotNil(actualOptions, @"Did not create sentry options");
    XCTAssertNil(error, @"Should not pass no error");
    XCTAssertEqual(
        actualOptions.enableAutoPerformanceTracing, true, @"Did not set Auto Performance Tracing");
}

- (void)testStartCreateOptionsWithDictionaryNativeCrashHandlingEnabled
{
    NSError *error = nil;

    NSDictionary *_Nonnull mockedReactNativeDictionary = @{
        @"dsn" : @"https://abcd@efgh.ingest.sentry.io/123456",
        @"enableNativeCrashHandling" : @YES,
    };
    SentryOptions *actualOptions =
        [RNSentryStart createOptionsWithDictionary:mockedReactNativeDictionary error:&error];
    XCTAssertNotNil(actualOptions, @"Did not create sentry options");
    XCTAssertNil(error, @"Should not pass no error");
    XCTAssertEqual(actualOptions.enableCrashHandler, YES, @"Did not set native crash handling");
}

- (void)testStartCreateOptionsWithDictionaryAutoPerformanceTracingEnabled
{
    NSError *error = nil;

    NSDictionary *_Nonnull mockedReactNativeDictionary = @{
        @"dsn" : @"https://abcd@efgh.ingest.sentry.io/123456",
        @"enableAutoPerformanceTracing" : @YES,
    };
    SentryOptions *actualOptions =
        [RNSentryStart createOptionsWithDictionary:mockedReactNativeDictionary error:&error];
    XCTAssertNotNil(actualOptions, @"Did not create sentry options");
    XCTAssertNil(error, @"Should not pass no error");
    XCTAssertEqual(
        actualOptions.enableAutoPerformanceTracing, true, @"Did not set Auto Performance Tracing");
}

- (void)testStartCreateOptionsWithDictionaryNativeCrashHandlingDisabled
{
    NSError *error = nil;

    NSDictionary *_Nonnull mockedReactNativeDictionary = @{
        @"dsn" : @"https://abcd@efgh.ingest.sentry.io/123456",
        @"enableNativeCrashHandling" : @NO,
    };
    SentryOptions *actualOptions =
        [RNSentryStart createOptionsWithDictionary:mockedReactNativeDictionary error:&error];
    XCTAssertNotNil(actualOptions, @"Did not create sentry options");
    XCTAssertNil(error, @"Should not pass no error");
    XCTAssertEqual(actualOptions.enableCrashHandler, NO, @"Did not disable native crash handling");
}

- (void)testStartCreateOptionsWithDictionaryAutoPerformanceTracingDisabled
{
    NSError *error = nil;

    NSDictionary *_Nonnull mockedReactNativeDictionary = @{
        @"dsn" : @"https://abcd@efgh.ingest.sentry.io/123456",
        @"enableAutoPerformanceTracing" : @NO,
    };
    SentryOptions *actualOptions =
        [RNSentryStart createOptionsWithDictionary:mockedReactNativeDictionary error:&error];
    XCTAssertNotNil(actualOptions, @"Did not create sentry options");
    XCTAssertNil(error, @"Should not pass no error");
    XCTAssertEqual(actualOptions.enableAutoPerformanceTracing, false,
        @"Did not disable Auto Performance Tracing");
}

- (void)testStartCreateOptionsWithDictionaryMetricKitEnabled
{
    NSError *error = nil;

    NSDictionary *_Nonnull mockedReactNativeDictionary = @{
        @"dsn" : @"https://abcd@efgh.ingest.sentry.io/123456",
        @"enableMetricKit" : @YES,
    };
    SentryOptions *actualOptions =
        [RNSentryStart createOptionsWithDictionary:mockedReactNativeDictionary error:&error];
    XCTAssertNotNil(actualOptions, @"Did not create sentry options");
    XCTAssertNil(error, @"Should not pass no error");
    XCTAssertTrue(actualOptions.enableMetricKit, @"Did not enable MetricKit");
}

- (void)testStartCreateOptionsWithDictionaryMetricKitDisabled
{
    NSError *error = nil;

    NSDictionary *_Nonnull mockedReactNativeDictionary = @{
        @"dsn" : @"https://abcd@efgh.ingest.sentry.io/123456",
        @"enableMetricKit" : @NO,
    };
    SentryOptions *actualOptions =
        [RNSentryStart createOptionsWithDictionary:mockedReactNativeDictionary error:&error];
    XCTAssertNotNil(actualOptions, @"Did not create sentry options");
    XCTAssertNil(error, @"Should not pass no error");
    XCTAssertFalse(actualOptions.enableMetricKit, @"Did not disable MetricKit");
}

- (void)testStartCreateOptionsWithDictionaryMetricKitDefault
{
    NSError *error = nil;

    NSDictionary *_Nonnull mockedReactNativeDictionary = @{
        @"dsn" : @"https://abcd@efgh.ingest.sentry.io/123456",
    };
    SentryOptions *actualOptions =
        [RNSentryStart createOptionsWithDictionary:mockedReactNativeDictionary error:&error];
    XCTAssertNotNil(actualOptions, @"Did not create sentry options");
    XCTAssertNil(error, @"Should not pass no error");
    XCTAssertFalse(actualOptions.enableMetricKit, @"MetricKit should be disabled by default");
}

- (void)testStartCreateOptionsWithDictionarySpotlightEnabled
{
    NSError *error = nil;

    NSDictionary *_Nonnull mockedReactNativeDictionary = @{
        @"dsn" : @"https://abcd@efgh.ingest.sentry.io/123456",
        @"spotlight" : @YES,
        @"defaultSidecarUrl" : @"http://localhost:8969/teststream",
    };
    SentryOptions *actualOptions =
        [RNSentryStart createOptionsWithDictionary:mockedReactNativeDictionary error:&error];
    XCTAssertNotNil(actualOptions, @"Did not create sentry options");
    XCTAssertNil(error, @"Should not pass no error");
    XCTAssertTrue(actualOptions.enableSpotlight, @"Did not enable spotlight");
    XCTAssertEqual(actualOptions.spotlightUrl, @"http://localhost:8969/teststream");
}

- (void)testStartCreateOptionsWithDictionarySpotlightOne
{
    NSError *error = nil;

    NSDictionary *_Nonnull mockedReactNativeDictionary = @{
        @"dsn" : @"https://abcd@efgh.ingest.sentry.io/123456",
        @"spotlight" : @1,
        @"defaultSidecarUrl" : @"http://localhost:8969/teststream",
    };
    SentryOptions *actualOptions =
        [RNSentryStart createOptionsWithDictionary:mockedReactNativeDictionary error:&error];
    XCTAssertNotNil(actualOptions, @"Did not create sentry options");
    XCTAssertNil(error, @"Should not pass no error");
    XCTAssertTrue(actualOptions.enableSpotlight, @"Did not enable spotlight");
    XCTAssertEqual(actualOptions.spotlightUrl, @"http://localhost:8969/teststream");
}

- (void)testStartCreateOptionsWithDictionarySpotlightUrl
{
    NSError *error = nil;

    NSDictionary *_Nonnull mockedReactNativeDictionary = @{
        @"dsn" : @"https://abcd@efgh.ingest.sentry.io/123456",
        @"spotlight" : @"http://localhost:8969/teststream",
    };
    SentryOptions *actualOptions =
        [RNSentryStart createOptionsWithDictionary:mockedReactNativeDictionary error:&error];
    XCTAssertNotNil(actualOptions, @"Did not create sentry options");
    XCTAssertNil(error, @"Should not pass no error");
    XCTAssertTrue(actualOptions.enableSpotlight, @"Did not enable spotlight");
    XCTAssertEqual(actualOptions.spotlightUrl, @"http://localhost:8969/teststream");
}

- (void)testStartCreateOptionsWithDictionarySpotlightDisabled
{
    NSError *error = nil;

    NSDictionary *_Nonnull mockedReactNativeDictionary = @{
        @"dsn" : @"https://abcd@efgh.ingest.sentry.io/123456",
        @"spotlight" : @NO,
    };
    SentryOptions *actualOptions =
        [RNSentryStart createOptionsWithDictionary:mockedReactNativeDictionary error:&error];
    XCTAssertNotNil(actualOptions, @"Did not create sentry options");
    XCTAssertNil(error, @"Should not pass no error");
    XCTAssertFalse(actualOptions.enableSpotlight, @"Did not disable spotlight");
}

- (void)testStartCreateOptionsWithDictionarySpotlightZero
{
    NSError *error = nil;

    NSDictionary *_Nonnull mockedReactNativeDictionary = @{
        @"dsn" : @"https://abcd@efgh.ingest.sentry.io/123456",
        @"spotlight" : @0,
    };
    SentryOptions *actualOptions =
        [RNSentryStart createOptionsWithDictionary:mockedReactNativeDictionary error:&error];
    XCTAssertNotNil(actualOptions, @"Did not create sentry options");
    XCTAssertNil(error, @"Should not pass no error");
    XCTAssertFalse(actualOptions.enableSpotlight, @"Did not disable spotlight");
}

- (void)testStartPassesErrorOnWrongDsn
{
    NSError *error = nil;

    NSDictionary *_Nonnull mockedReactNativeDictionary = @{
        @"dsn" : @"not_a_valid_dsn",
    };
    SentryOptions *actualOptions =
        [RNSentryStart createOptionsWithDictionary:mockedReactNativeDictionary error:&error];

    XCTAssertNil(actualOptions, @"Created invalid sentry options");
    XCTAssertNotNil(error, @"Did not created error on invalid dsn");
}

- (void)testStartBeforeBreadcrumbsCallbackFiltersOutSentryDsnRequestBreadcrumbs
{
    NSError *error = nil;

    NSDictionary *_Nonnull mockedDictionary = @{
        @"dsn" : @"https://abc@def.ingest.sentry.io/1234567",
        @"devServerUrl" : @"http://localhost:8081"
    };
    SentryOptions *options = [RNSentryStart createOptionsWithDictionary:mockedDictionary
                                                                  error:&error];

    SentryBreadcrumb *breadcrumb = [[SentryBreadcrumb alloc] init];
    breadcrumb.type = @"http";
    breadcrumb.data = @{ @"url" : @"https://def.ingest.sentry.io/1234567" };

    SentryBreadcrumb *result = options.beforeBreadcrumb(breadcrumb);

    XCTAssertNil(result, @"Breadcrumb should be filtered out");
}

- (void)testStartBeforeBreadcrumbsCallbackFiltersOutDevServerRequestBreadcrumbs
{
    NSError *error = nil;

    NSString *mockDevServer = @"http://localhost:8081";

    NSDictionary *_Nonnull mockedDictionary =
        @{ @"dsn" : @"https://abc@def.ingest.sentry.io/1234567", @"devServerUrl" : mockDevServer };
    SentryOptions *options = [RNSentryStart createOptionsWithDictionary:mockedDictionary
                                                                  error:&error];

    SentryBreadcrumb *breadcrumb = [[SentryBreadcrumb alloc] init];
    breadcrumb.type = @"http";
    breadcrumb.data = @{ @"url" : mockDevServer };

    SentryBreadcrumb *result = options.beforeBreadcrumb(breadcrumb);

    XCTAssertNil(result, @"Breadcrumb should be filtered out");
}

- (void)testStartBeforeBreadcrumbsCallbackDoesNotFiltersOutNonDevServerOrDsnRequestBreadcrumbs
{
    NSError *error = nil;

    NSDictionary *_Nonnull mockedDictionary = @{
        @"dsn" : @"https://abc@def.ingest.sentry.io/1234567",
        @"devServerUrl" : @"http://localhost:8081"
    };
    SentryOptions *options = [RNSentryStart createOptionsWithDictionary:mockedDictionary
                                                                  error:&error];

    SentryBreadcrumb *breadcrumb = [[SentryBreadcrumb alloc] init];
    breadcrumb.type = @"http";
    breadcrumb.data = @{ @"url" : @"http://testurl.com/service" };

    SentryBreadcrumb *result = options.beforeBreadcrumb(breadcrumb);

    XCTAssertEqual(breadcrumb, result);
}

- (void)
    testStartBeforeBreadcrumbsCallbackKeepsBreadcrumbWhenDevServerUrlIsNotPassedAndDsnDoesNotMatch
{
    NSError *error = nil;

    NSDictionary *_Nonnull mockedDictionary = @{ // dsn is always validated in SentryOptions initialization
        @"dsn" : @"https://abc@def.ingest.sentry.io/1234567"
    };
    SentryOptions *options = [RNSentryStart createOptionsWithDictionary:mockedDictionary
                                                                  error:&error];

    SentryBreadcrumb *breadcrumb = [[SentryBreadcrumb alloc] init];
    breadcrumb.type = @"http";
    breadcrumb.data = @{ @"url" : @"http://testurl.com/service" };

    SentryBreadcrumb *result = options.beforeBreadcrumb(breadcrumb);

    XCTAssertEqual(breadcrumb, result);
}

#if SENTRY_TARGET_PROFILING_SUPPORTED
// Regression test for the v8.0.0 bug where the init path (RNSentryStart) did not
// handle `_experiments.profilingOptions`, silently dropping iOS UI profiling config.
// This pins the full entry point used by `initNativeSdk` in RNSentry.mm.
- (void)testStartWithDictionaryInstallsConfigureProfilingFromExperimentsProfilingOptions
{
    NSError *error = nil;

    NSDictionary *_Nonnull mockedReactNativeDictionary = @{
        @"dsn" : @"https://abcd@efgh.ingest.sentry.io/123456",
        @"_experiments" : @ {
            @"profilingOptions" : @ {
                @"profileSessionSampleRate" : @1.0,
                @"lifecycle" : @"trace",
                @"startOnAppStart" : @YES,
            },
        },
    };
    [RNSentryStart startWithOptions:mockedReactNativeDictionary error:&error];
    SentryOptions *actualOptions = RNSentryInternal.options;

    XCTAssertNotNil(actualOptions, @"Did not create sentry options");
    XCTAssertNil(error, @"Should not pass no error");
    XCTAssertNotNil(actualOptions.configureProfiling,
        @"configureProfiling must be installed after startWithOptions when profilingOptions is "
        @"present");

    SentryProfileOptions *probe = [[SentryProfileOptions alloc] init];
    actualOptions.configureProfiling(probe);
    XCTAssertEqual(probe.sessionSampleRate, 1.0f);
    XCTAssertEqual(probe.lifecycle, SentryProfileLifecycleManual);
    XCTAssertTrue(probe.profileAppStarts);
}

- (void)testStartCreateOptionsWithDictionaryProfilingOptionsInstallsConfigureProfiling
{
    NSError *error = nil;

    NSDictionary *_Nonnull mockedReactNativeDictionary = @{
        @"dsn" : @"https://abcd@efgh.ingest.sentry.io/123456",
        @"_experiments" : @ {
            @"profilingOptions" : @ {
                @"profileSessionSampleRate" : @1.0,
                @"lifecycle" : @"trace",
                @"startOnAppStart" : @YES,
            },
        },
    };
    SentryOptions *actualOptions =
        [RNSentryStart createOptionsWithDictionary:mockedReactNativeDictionary error:&error];

    XCTAssertNotNil(actualOptions, @"Did not create sentry options");
    XCTAssertNil(error, @"Should not pass no error");
    XCTAssertNotNil(actualOptions.configureProfiling,
        @"configureProfiling callback should be installed when profilingOptions is present");

    SentryProfileOptions *probe = [[SentryProfileOptions alloc] init];
    actualOptions.configureProfiling(probe);
    XCTAssertEqual(probe.sessionSampleRate, 1.0f);
    XCTAssertEqual(probe.lifecycle, SentryProfileLifecycleManual);
    XCTAssertTrue(probe.profileAppStarts);
}

- (void)testStartCreateOptionsWithDictionaryProfilingOptionsMissingDoesNotInstallConfigureProfiling
{
    NSError *error = nil;

    NSDictionary *_Nonnull mockedReactNativeDictionary = @{
        @"dsn" : @"https://abcd@efgh.ingest.sentry.io/123456",
    };
    SentryOptions *actualOptions =
        [RNSentryStart createOptionsWithDictionary:mockedReactNativeDictionary error:&error];

    XCTAssertNotNil(actualOptions, @"Did not create sentry options");
    XCTAssertNil(error, @"Should not pass no error");
    XCTAssertNil(actualOptions.configureProfiling,
        @"configureProfiling callback should not be installed without profilingOptions");
}

- (void)testStartCreateOptionsWithDictionaryEmptyExperimentsDoesNotInstallConfigureProfiling
{
    NSError *error = nil;

    NSDictionary *_Nonnull mockedReactNativeDictionary = @{
        @"dsn" : @"https://abcd@efgh.ingest.sentry.io/123456",
        @"_experiments" : @ { },
    };
    SentryOptions *actualOptions =
        [RNSentryStart createOptionsWithDictionary:mockedReactNativeDictionary error:&error];

    XCTAssertNotNil(actualOptions, @"Did not create sentry options");
    XCTAssertNil(error, @"Should not pass no error");
    XCTAssertNil(actualOptions.configureProfiling,
        @"configureProfiling callback should not be installed when profilingOptions is absent");
}
#endif

- (void)testStartCreateOptionsWithDictionaryEnableUnhandledCPPExceptionsV2Enabled
{
    NSError *error = nil;

    NSDictionary *_Nonnull mockedReactNativeDictionary = @{
        @"dsn" : @"https://abcd@efgh.ingest.sentry.io/123456",
        @"_experiments" : @ {
            @"enableUnhandledCPPExceptionsV2" : @YES,
        },
    };
    SentryOptions *actualOptions =
        [RNSentryStart createOptionsWithDictionary:mockedReactNativeDictionary error:&error];

    XCTAssertNotNil(actualOptions, @"Did not create sentry options");
    XCTAssertNil(error, @"Should not pass no error");
    XCTAssertTrue(actualOptions.experimental.enableUnhandledCPPExceptionsV2,
        @"enableUnhandledCPPExceptionsV2 should be enabled");
}

- (void)testStartCreateOptionsWithDictionaryEnableUnhandledCPPExceptionsV2Disabled
{
    NSError *error = nil;

    NSDictionary *_Nonnull mockedReactNativeDictionary = @{
        @"dsn" : @"https://abcd@efgh.ingest.sentry.io/123456",
        @"_experiments" : @ {
            @"enableUnhandledCPPExceptionsV2" : @NO,
        },
    };
    SentryOptions *actualOptions =
        [RNSentryStart createOptionsWithDictionary:mockedReactNativeDictionary error:&error];

    XCTAssertNotNil(actualOptions, @"Did not create sentry options");
    XCTAssertNil(error, @"Should not pass no error");
    XCTAssertFalse(actualOptions.experimental.enableUnhandledCPPExceptionsV2,
        @"enableUnhandledCPPExceptionsV2 should be disabled");
}

- (void)testStartCreateOptionsWithDictionaryEnableUnhandledCPPExceptionsV2Default
{
    NSError *error = nil;

    NSDictionary *_Nonnull mockedReactNativeDictionary = @{
        @"dsn" : @"https://abcd@efgh.ingest.sentry.io/123456",
    };
    SentryOptions *actualOptions =
        [RNSentryStart createOptionsWithDictionary:mockedReactNativeDictionary error:&error];

    XCTAssertNotNil(actualOptions, @"Did not create sentry options");
    XCTAssertNil(error, @"Should not pass no error");
    XCTAssertFalse(actualOptions.experimental.enableUnhandledCPPExceptionsV2,
        @"enableUnhandledCPPExceptionsV2 should default to disabled");
}

- (void)testStartCreateOptionsWithDictionaryEnableWatchdogTerminationsV2Enabled
{
    NSError *error = nil;

    NSDictionary *_Nonnull mockedReactNativeDictionary = @{
        @"dsn" : @"https://abcd@efgh.ingest.sentry.io/123456",
        @"_experiments" : @ {
            @"enableWatchdogTerminationsV2" : @YES,
        },
    };
    SentryOptions *actualOptions =
        [RNSentryStart createOptionsWithDictionary:mockedReactNativeDictionary error:&error];

    XCTAssertNotNil(actualOptions, @"Did not create sentry options");
    XCTAssertNil(error, @"Should not pass no error");
    XCTAssertTrue(actualOptions.experimental.enableWatchdogTerminationsV2,
        @"enableWatchdogTerminationsV2 should be enabled");
}

- (void)testStartCreateOptionsWithDictionaryEnableWatchdogTerminationsV2Disabled
{
    NSError *error = nil;

    NSDictionary *_Nonnull mockedReactNativeDictionary = @{
        @"dsn" : @"https://abcd@efgh.ingest.sentry.io/123456",
        @"_experiments" : @ {
            @"enableWatchdogTerminationsV2" : @NO,
        },
    };
    SentryOptions *actualOptions =
        [RNSentryStart createOptionsWithDictionary:mockedReactNativeDictionary error:&error];

    XCTAssertNotNil(actualOptions, @"Did not create sentry options");
    XCTAssertNil(error, @"Should not pass no error");
    XCTAssertFalse(actualOptions.experimental.enableWatchdogTerminationsV2,
        @"enableWatchdogTerminationsV2 should be disabled");
}

- (void)testStartCreateOptionsWithDictionaryEnableWatchdogTerminationsV2Default
{
    NSError *error = nil;

    NSDictionary *_Nonnull mockedReactNativeDictionary = @{
        @"dsn" : @"https://abcd@efgh.ingest.sentry.io/123456",
    };
    SentryOptions *actualOptions =
        [RNSentryStart createOptionsWithDictionary:mockedReactNativeDictionary error:&error];

    XCTAssertNotNil(actualOptions, @"Did not create sentry options");
    XCTAssertNil(error, @"Should not pass no error");
    XCTAssertFalse(actualOptions.experimental.enableWatchdogTerminationsV2,
        @"enableWatchdogTerminationsV2 should default to disabled");
}

- (void)testStartEventFromSentryCocoaReactNativeHasOriginAndEnvironmentTags
{
    SentryEvent *testEvent = [[SentryEvent alloc] init];
    testEvent.sdk = @{
        @"name" : @"sentry.cocoa.react-native",
    };

    [RNSentryStart setEventOriginTag:testEvent];

    XCTAssertEqual(testEvent.tags[@"event.origin"], @"ios");
    XCTAssertEqual(testEvent.tags[@"event.environment"], @"native");
}

- (void)testStartEventFromSentryReactNativeOriginAndEnvironmentTagsAreOverwritten
{
    SentryEvent *testEvent = [[SentryEvent alloc] init];
    testEvent.sdk = @{
        @"name" : @"sentry.cocoa.react-native",
    };
    testEvent.tags = @{
        @"event.origin" : @"testEventOriginTag",
        @"event.environment" : @"testEventEnvironmentTag",
    };

    [RNSentryStart setEventOriginTag:testEvent];

    XCTAssertEqual(testEvent.tags[@"event.origin"], @"ios");
    XCTAssertEqual(testEvent.tags[@"event.environment"], @"native");
}

#pragma mark - captureReplayWithReturnValue Tests

#if SENTRY_TARGET_REPLAY_SUPPORTED
- (void)testCaptureReplayWithReturnValueReturnsFalseWhenReplayNotRunning
{
    // Without starting the SDK with replay enabled,
    // the replay integration should not be available
    // and captureReplayWithReturnValue should return NO
    BOOL result = [RNSentry captureReplayWithReturnValue];
    XCTAssertFalse(result,
        @"captureReplayWithReturnValue should return NO when replay integration is not available");
}

- (void)testCaptureReplayWithReturnValueReturnsFalseWithoutInit
{
    // When the SDK is not initialized at all, there should be no replay integration
    // and captureReplayWithReturnValue should return NO without crashing
    BOOL result = [RNSentry captureReplayWithReturnValue];
    XCTAssertFalse(result,
        @"captureReplayWithReturnValue should return NO without crashing when SDK is not "
        @"initialized");
}
#endif

#pragma mark - RNSentryStart enableLogs Tests

- (void)testStartCreateOptionsWithDictionaryEnableLogsEnabled
{
    NSError *error = nil;

    NSDictionary *_Nonnull mockedReactNativeDictionary = @{
        @"dsn" : @"https://abcd@efgh.ingest.sentry.io/123456",
        @"enableLogs" : @YES,
    };
    SentryOptions *actualOptions =
        [RNSentryStart createOptionsWithDictionary:mockedReactNativeDictionary error:&error];

    XCTAssertNotNil(actualOptions, @"Did not create sentry options");
    XCTAssertNil(error, @"Should not pass no error");

    BOOL enableLogs = [[actualOptions valueForKey:@"enableLogs"] boolValue];
    XCTAssertTrue(enableLogs, @"enableLogs should be enabled");
}

- (void)testStartCreateOptionsWithDictionaryEnableLogsDisabled
{
    NSError *error = nil;

    NSDictionary *_Nonnull mockedReactNativeDictionary = @{
        @"dsn" : @"https://abcd@efgh.ingest.sentry.io/123456",
        @"enableLogs" : @NO,
    };
    SentryOptions *actualOptions =
        [RNSentryStart createOptionsWithDictionary:mockedReactNativeDictionary error:&error];

    XCTAssertNotNil(actualOptions, @"Did not create sentry options");
    XCTAssertNil(error, @"Should not pass no error");
    BOOL enableLogs = [[actualOptions valueForKey:@"enableLogs"] boolValue];
    XCTAssertFalse(enableLogs, @"enableLogs should be disabled");
}

#pragma mark - RNSentryStart ignoreErrors Tests

- (void)testStartIgnoreErrorsDropsMatchingExceptionValue
{
    RNSentry *rnSentry = [[RNSentry alloc] init];
    NSError *error = nil;
    NSMutableDictionary *mockedOptions = [@{
        @"dsn" : @"https://abc@def.ingest.sentry.io/1234567",
        @"ignoreErrorsRegex" : @[ @"IgnoreMe.*" ]
    } mutableCopy];
    mockedOptions = [rnSentry prepareOptions:mockedOptions];
    SentryOptions *options = [RNSentryStart createOptionsWithDictionary:mockedOptions error:&error];
    XCTAssertNotNil(options);
    XCTAssertNil(error);
    SentryEvent *event = [[SentryEvent alloc] init];
    SentryException *exception =
        [[SentryException alloc] initWithValue:@"IgnoreMe: This should be ignored" type:nil];
    event.exceptions = @[ exception ];
    SentryEvent *result = options.beforeSend(event);
    XCTAssertNil(result, @"Event with matching exception.value should be dropped");
}

- (void)testStartIgnoreErrorsDropsMatchingEventMessage
{
    RNSentry *rnSentry = [[RNSentry alloc] init];
    NSError *error = nil;
    NSMutableDictionary *mockedOptions = [@{
        @"dsn" : @"https://abc@def.ingest.sentry.io/1234567",
        @"ignoreErrorsStr" : @[ @"DropThisError" ]
    } mutableCopy];
    mockedOptions = [rnSentry prepareOptions:mockedOptions];
    SentryOptions *options = [RNSentryStart createOptionsWithDictionary:mockedOptions error:&error];
    XCTAssertNotNil(options);
    XCTAssertNil(error);
    SentryEvent *event = [[SentryEvent alloc] init];
    SentryMessage *msg =
        [[SentryMessage alloc] initWithFormatted:@"DropThisError: should be dropped"];
    msg.message = @"DropThisError: should be dropped";
    event.message = msg;
    SentryEvent *result = options.beforeSend(event);
    XCTAssertNil(result, @"Event with matching event.message.formatted should be dropped");
}

- (void)testStartIgnoreErrorsDropsMatchingFormattedOnlyMessage
{
    RNSentry *rnSentry = [[RNSentry alloc] init];
    NSError *error = nil;
    NSMutableDictionary *mockedOptions = [@{
        @"dsn" : @"https://abc@def.ingest.sentry.io/1234567",
        @"ignoreErrorsStr" : @[ @"DropThisError" ]
    } mutableCopy];
    mockedOptions = [rnSentry prepareOptions:mockedOptions];
    SentryOptions *options = [RNSentryStart createOptionsWithDictionary:mockedOptions error:&error];
    XCTAssertNotNil(options);
    XCTAssertNil(error);
    // A native `captureMessage` sets only `formatted`.
    SentryEvent *ignoredEvent = [[SentryEvent alloc] init];
    ignoredEvent.message =
        [[SentryMessage alloc] initWithFormatted:@"DropThisError: native message"];
    SentryEvent *keptEvent = [[SentryEvent alloc] init];
    keptEvent.message = [[SentryMessage alloc] initWithFormatted:@"Keep this native message"];

    SentryEvent *ignoredResult = options.beforeSend(ignoredEvent);
    SentryEvent *keptResult = options.beforeSend(keptEvent);

    XCTAssertNil(ignoredResult, @"Event with matching message.formatted should be dropped");
    XCTAssertNotNil(keptResult, @"Event with non-matching message.formatted should be kept");
}

- (void)testStartIgnoreErrorsRunsBeforeBeforeSendOfConfigureOptions
{
    __block NSUInteger configureOptionsBeforeSendCalls = 0;
    [RNSentryStart setConfigureOptions:^(SentryOptions *options) {
        XCTAssertNil(options.beforeSend);
        options.beforeSend = ^SentryEvent *(SentryEvent *event) {
            configureOptionsBeforeSendCalls++;
            return event;
        };
    }];
    RNSentry *rnSentry = [[RNSentry alloc] init];
    NSError *error = nil;
    NSMutableDictionary *mockedOptions = [@{
        @"dsn" : @"https://abc@def.ingest.sentry.io/1234567",
        @"ignoreErrorsStr" : @[ @"DropThisError" ]
    } mutableCopy];
    mockedOptions = [rnSentry prepareOptions:mockedOptions];
    [RNSentryStart startWithOptions:mockedOptions error:&error];
    [RNSentryStart setConfigureOptions:nil];
    XCTAssertNil(error);
    SentryOptions *options = RNSentryInternal.options;

    SentryEvent *ignoredEvent = [[SentryEvent alloc] init];
    SentryMessage *ignoredMessage =
        [[SentryMessage alloc] initWithFormatted:@"DropThisError: should be dropped"];
    ignoredMessage.message = @"DropThisError: should be dropped";
    ignoredEvent.message = ignoredMessage;
    XCTAssertNil(
        options.beforeSend(ignoredEvent), @"Event matching ignoreErrors should be dropped");
    XCTAssertEqual(configureOptionsBeforeSendCalls, 0);

    SentryEvent *keptEvent = [[SentryEvent alloc] init];
    XCTAssertNotNil(
        options.beforeSend(keptEvent), @"Event not matching ignoreErrors should be kept");
    XCTAssertEqual(configureOptionsBeforeSendCalls, 1);
}

- (void)testStartIgnoreErrorsDoesNotDropNonMatchingEvent
{
    RNSentry *rnSentry = [[RNSentry alloc] init];
    NSError *error = nil;
    NSMutableDictionary *mockedOptions = [@{
        @"dsn" : @"https://abc@def.ingest.sentry.io/1234567",
        @"ignoreErrorsRegex" : @[ @"IgnoreMe.*" ]
    } mutableCopy];
    mockedOptions = [rnSentry prepareOptions:mockedOptions];
    SentryOptions *options = [RNSentryStart createOptionsWithDictionary:mockedOptions error:&error];
    XCTAssertNotNil(options);
    XCTAssertNil(error);
    SentryEvent *event = [[SentryEvent alloc] init];
    SentryException *exception =
        [[SentryException alloc] initWithValue:@"SomeOtherError: should not be ignored" type:nil];
    event.exceptions = @[ exception ];
    SentryMessage *msg = [[SentryMessage alloc] initWithFormatted:@"SomeOtherMessage"];
    msg.message = @"SomeOtherMessage";
    event.message = msg;
    SentryEvent *result = options.beforeSend(event);
    XCTAssertNotNil(result, @"Event with non-matching error should not be dropped");
}

- (void)testStartIgnoreErrorsDropsMatchingExactString
{
    RNSentry *rnSentry = [[RNSentry alloc] init];
    NSError *error = nil;
    NSMutableDictionary *mockedOptions = [@{
        @"dsn" : @"https://abc@def.ingest.sentry.io/1234567",
        @"ignoreErrorsStr" : @[ @"ExactError" ]
    } mutableCopy];
    mockedOptions = [rnSentry prepareOptions:mockedOptions];
    SentryOptions *options = [RNSentryStart createOptionsWithDictionary:mockedOptions error:&error];
    XCTAssertNotNil(options);
    XCTAssertNil(error);
    SentryEvent *event = [[SentryEvent alloc] init];
    SentryMessage *msg = [[SentryMessage alloc] initWithFormatted:@"ExactError"];
    msg.message = @"ExactError";
    event.message = msg;
    SentryEvent *result = options.beforeSend(event);
    XCTAssertNil(result, @"Event with exactly matching string should be dropped");
}

- (void)testStartIgnoreErrorsRegexAndStringBothWork
{
    RNSentry *rnSentry = [[RNSentry alloc] init];
    NSError *error = nil;
    NSMutableDictionary *mockedOptions = [@{
        @"dsn" : @"https://abc@def.ingest.sentry.io/1234567",
        @"ignoreErrorsStr" : @[ @"ExactError" ],
        @"ignoreErrorsRegex" : @[ @"IgnoreMe.*" ],

    } mutableCopy];
    mockedOptions = [rnSentry prepareOptions:mockedOptions];
    SentryOptions *options = [RNSentryStart createOptionsWithDictionary:mockedOptions error:&error];
    XCTAssertNotNil(options);
    XCTAssertNil(error);
    SentryEvent *event1 = [[SentryEvent alloc] init];
    SentryException *exception =
        [[SentryException alloc] initWithValue:@"IgnoreMe: This should be ignored" type:nil];
    event1.exceptions = @[ exception ];
    SentryEvent *result1 = options.beforeSend(event1);
    XCTAssertNil(result1, @"Event with matching regex should be dropped");
    SentryEvent *event2 = [[SentryEvent alloc] init];
    SentryMessage *msg = [[SentryMessage alloc] initWithFormatted:@"ExactError"];
    msg.message = @"ExactError";
    event2.message = msg;
    SentryEvent *result2 = options.beforeSend(event2);
    XCTAssertNil(result2, @"Event with exactly matching string should be dropped");
    SentryEvent *event3 = [[SentryEvent alloc] init];
    SentryMessage *msg3 = [[SentryMessage alloc] initWithFormatted:@"OtherError"];
    msg3.message = @"OtherError";
    event3.message = msg3;
    SentryEvent *result3 = options.beforeSend(event3);
    XCTAssertNotNil(result3, @"Event with non-matching error should not be dropped");
}

#pragma mark - RNSentryStart beforeSend duplicate filtering

- (void)testStartBeforeSendFiltersOutUnhandledJSException
{
    RNSentry *rnSentry = [[RNSentry alloc] init];
    NSError *error = nil;
    NSMutableDictionary *mockedOptions = [@{
        @"dsn" : @"https://abc@def.ingest.sentry.io/1234567",
    } mutableCopy];
    mockedOptions = [rnSentry prepareOptions:mockedOptions];
    SentryOptions *options = [RNSentryStart createOptionsWithDictionary:mockedOptions error:&error];
    [RNSentryStart updateWithReactFinals:options];
    XCTAssertNotNil(options);
    XCTAssertNil(error);

    SentryEvent *event = [[SentryEvent alloc] init];
    SentryException *exception = [[SentryException alloc] initWithValue:@"Error: Test error"
                                                                   type:@"Unhandled JS Exception"];
    event.exceptions = @[ exception ];
    SentryEvent *result = options.beforeSend(event);
    XCTAssertNil(result, @"Event with Unhandled JS Exception should be dropped");
}

- (void)testStartBeforeSendFiltersOutJSErrorCppException
{
    RNSentry *rnSentry = [[RNSentry alloc] init];
    NSError *error = nil;
    NSMutableDictionary *mockedOptions = [@{
        @"dsn" : @"https://abc@def.ingest.sentry.io/1234567",
    } mutableCopy];
    mockedOptions = [rnSentry prepareOptions:mockedOptions];
    SentryOptions *options = [RNSentryStart createOptionsWithDictionary:mockedOptions error:&error];
    [RNSentryStart updateWithReactFinals:options];
    XCTAssertNotNil(options);
    XCTAssertNil(error);

    SentryEvent *event1 = [[SentryEvent alloc] init];
    SentryException *exception1 = [[SentryException alloc]
        initWithValue:@"N8facebook3jsi7JSErrorE: ExceptionsManager.reportException raised an "
                      @"exception: Unhandled JS Exception: Error: Test error"
                 type:@"C++ Exception"];
    event1.exceptions = @[ exception1 ];
    SentryEvent *result1 = options.beforeSend(event1);
    XCTAssertNil(
        result1, @"Event with ExceptionsManager.reportException in value should be dropped");

    SentryEvent *event2 = [[SentryEvent alloc] init];
    SentryException *exception2 = [[SentryException alloc]
        initWithValue:@"ExceptionsManager.reportException raised an exception: Unhandled JS "
                      @"Exception: Error: Test"
                 type:@"SomeOtherException"];
    event2.exceptions = @[ exception2 ];
    SentryEvent *result2 = options.beforeSend(event2);
    XCTAssertNil(
        result2, @"Event with ExceptionsManager.reportException in value should be dropped");

    SentryEvent *event3 = [[SentryEvent alloc] init];
    SentryException *exception3 =
        [[SentryException alloc] initWithValue:@"std::runtime_error: Some other C++ error occurred"
                                          type:@"C++ Exception"];
    event3.exceptions = @[ exception3 ];
    SentryEvent *result3 = options.beforeSend(event3);
    XCTAssertNotNil(result3,
        @"Legitimate C++ exception without ExceptionsManager.reportException should not be "
        @"dropped");
}

@end
