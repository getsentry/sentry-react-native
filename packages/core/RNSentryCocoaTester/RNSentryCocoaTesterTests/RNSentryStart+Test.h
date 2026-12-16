#import "RNSentryStart.h"

@interface RNSentryStart (Test)

+ (void)setEventOriginTag:(SentryEvent *)event;

+ (void)setConfigureOptions:(void (^)(SentryOptions *options))configureOptions;

@end
