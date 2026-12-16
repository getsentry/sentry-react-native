package io.sentry.react;

import com.facebook.react.bridge.ReadableArray;
import com.facebook.react.bridge.ReadableMap;
import com.facebook.react.bridge.ReadableType;
import io.sentry.ILogger;
import io.sentry.SentryEvent;
import io.sentry.SentryLevel;
import io.sentry.protocol.Message;
import io.sentry.protocol.SentryException;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Pattern;
import org.jetbrains.annotations.NotNull;
import org.jetbrains.annotations.Nullable;

/**
 * The JS `ignoreErrors` option for native events, matched like JS does: strings as substrings,
 * regexes anywhere, against the message and the thrown exception's value and `type: value`.
 * sentry-java's `ignoredErrors` isn't used, because it also matches the exception's package.
 */
final class RNSentryIgnoreErrors {
  private final @NotNull List<String> strings;
  private final @NotNull List<Pattern> regexes;
  private final @NotNull ILogger logger;

  private RNSentryIgnoreErrors(
      @NotNull List<String> strings, @NotNull List<Pattern> regexes, @NotNull ILogger logger) {
    this.strings = strings;
    this.regexes = regexes;
    this.logger = logger;
  }

  /** Returns null when the options have no patterns. */
  static @Nullable RNSentryIgnoreErrors fromOptions(
      @NotNull ReadableMap rnOptions, @NotNull ILogger logger) {
    final List<String> strings = getStrings(rnOptions, "ignoreErrorsStr");
    final List<Pattern> regexes = new ArrayList<>();
    for (String source : getStrings(rnOptions, "ignoreErrorsRegex")) {
      try {
        regexes.add(Pattern.compile(source));
      } catch (Throwable e) { // NOPMD - an invalid or too complex regex must not break the start
        logger.log(SentryLevel.WARNING, "Skipping invalid ignoreErrors regex: " + source, e);
      }
    }

    if (strings.isEmpty() && regexes.isEmpty()) {
      return null;
    }
    return new RNSentryIgnoreErrors(strings, regexes, logger);
  }

  // Only an array of strings is used, so options from a hand-written file can't break the start.
  private static @NotNull List<String> getStrings(
      @NotNull ReadableMap rnOptions, @NotNull String key) {
    final List<String> strings = new ArrayList<>();
    if (!rnOptions.hasKey(key) || rnOptions.getType(key) != ReadableType.Array) {
      return strings;
    }
    final @Nullable ReadableArray array = rnOptions.getArray(key);
    if (array == null) {
      return strings;
    }
    for (int i = 0; i < array.size(); i++) {
      if (array.getType(i) == ReadableType.String) {
        final @Nullable String value = array.getString(i);
        if (value != null) {
          strings.add(value);
        }
      }
    }
    return strings;
  }

  /**
   * Returns false when matching throws, for example a regex that overflows the stack on a long
   * text: sentry-java drops the event when `beforeSend` throws, and that event can be a crash.
   */
  boolean isIgnored(@NotNull SentryEvent event) {
    try {
      for (String text : possibleMessages(event)) {
        if (matches(text)) {
          return true;
        }
      }
      return false;
    } catch (Throwable e) { // NOPMD - keep the event on any failure
      logger.log(SentryLevel.ERROR, "Failed to match ignoreErrors, keeping the event.", e);
      return false;
    }
  }

  private boolean matches(@NotNull String text) {
    for (String str : strings) {
      if (text.contains(str)) {
        return true;
      }
    }
    for (Pattern regex : regexes) {
      if (regex.matcher(text).find()) {
        return true;
      }
    }
    return false;
  }

  // Like `getPossibleEventMessages` in JS, plus the message template, which JS events don't have.
  private static @NotNull List<String> possibleMessages(@NotNull SentryEvent event) {
    final List<String> texts = new ArrayList<>();

    final @Nullable Message message = event.getMessage();
    if (message != null) {
      addIfNotNull(texts, message.getFormatted());
      addIfNotNull(texts, message.getMessage());
    }

    // The thrown exception is the last one. Events not processed yet only have the throwable.
    @Nullable String type = null;
    @Nullable String value = null;
    final @Nullable List<SentryException> exceptions = event.getExceptions();
    if (exceptions != null && !exceptions.isEmpty()) {
      final SentryException thrown = exceptions.get(exceptions.size() - 1);
      type = thrown.getType();
      value = thrown.getValue();
    } else if (event.getThrowable() != null) {
      type = event.getThrowable().getClass().getSimpleName();
      value = event.getThrowable().getMessage();
    }
    if (value != null && !value.isEmpty()) {
      texts.add(value);
      if (type != null) {
        texts.add(type + ": " + value);
      }
    }
    return texts;
  }

  private static void addIfNotNull(@NotNull List<String> texts, @Nullable String text) {
    if (text != null) {
      texts.add(text);
    }
  }
}
