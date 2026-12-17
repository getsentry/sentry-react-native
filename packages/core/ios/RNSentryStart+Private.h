#import "RNSentryStart.h"

@interface RNSentryStart ()

/**
 * Keeps the configureOptions callback of the manual native initialization, so that a start
 * requested from JS applies it again. Pass nil to forget it.
 */
+ (void)setConfigureOptions:(void (^_Nullable)(SentryOptions *_Nonnull options))configureOptions;

@end
