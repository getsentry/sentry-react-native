#import "SentrySDKWrapper.h"
#import <XCTest/XCTest.h>
@import Sentry;
@import RNSentry.Swift;

@interface RNSentryFeatureFlagsTests : XCTestCase
@end

@implementation RNSentryFeatureFlagsTests

- (void)setUp
{
    [super setUp];
    [SentrySDK startWithConfigureOptions:^(
        SentryOptions *options) { options.dsn = @"https://abcd@efgh.ingest.sentry.io/123456"; }];
}

- (void)tearDown
{
    [SentrySDK close];
    [super tearDown];
}

- (NSArray<NSString *> *)flagNames
{
    __block NSArray *values = nil;
    [SentrySDKWrapper configureScope:^(
        SentryScope *scope) { values = [scope serialize][@"context"][@"flags"][@"values"]; }];
    return [values valueForKey:@"flag"] ?: @[];
}

- (void)testClearFeatureFlagsRemovesTheFlagsFromTheScope
{
    [RNSentryInternal addFeatureFlag:@"old-flag" value:YES];
    XCTAssertEqualObjects([self flagNames], @[ @"old-flag" ]);

    [RNSentryInternal clearFeatureFlags];

    XCTAssertEqualObjects([self flagNames], @[]);
}

- (void)testFlagsAddedAfterClearFeatureFlagsAreKept
{
    [RNSentryInternal addFeatureFlag:@"old-flag" value:YES];
    [RNSentryInternal clearFeatureFlags];
    [RNSentryInternal addFeatureFlag:@"new-flag" value:NO];

    XCTAssertEqualObjects([self flagNames], @[ @"new-flag" ]);
}

- (void)testClearFeatureFlagsDoesNotCrashWhenNotStarted
{
    [SentrySDK close];
    [RNSentryInternal clearFeatureFlags];
}

@end
