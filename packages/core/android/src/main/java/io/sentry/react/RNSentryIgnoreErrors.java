package io.sentry.react;

import com.facebook.react.bridge.ReadableArray;
import com.facebook.react.bridge.ReadableMap;
import io.sentry.ILogger;
import io.sentry.SentryEvent;
import io.sentry.SentryLevel;
import io.sentry.protocol.Message;
import io.sentry.protocol.SentryException;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Pattern;
import java.util.regex.PatternSyntaxException;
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

  private RNSentryIgnoreErrors(@NotNull List<String> strings, @NotNull List<Pattern> regexes) {
    this.strings = strings;
    this.regexes = regexes;
  }

  /** Returns null when the options have no patterns. */
  static @Nullable RNSentryIgnoreErrors fromOptions(
      @NotNull ReadableMap rnOptions, @NotNull ILogger logger) {
    final List<String> strings = new ArrayList<>();
    final List<Pattern> regexes = new ArrayList<>();

    final @Nullable ReadableArray strErrors =
        rnOptions.hasKey("ignoreErrorsStr") ? rnOptions.getArray("ignoreErrorsStr") : null;
    if (strErrors != null) {
      for (int i = 0; i < strErrors.size(); i++) {
        final @Nullable String str = strErrors.getString(i);
        if (str != null) {
          strings.add(str);
        }
      }
    }

    final @Nullable ReadableArray regErrors =
        rnOptions.hasKey("ignoreErrorsRegex") ? rnOptions.getArray("ignoreErrorsRegex") : null;
    if (regErrors != null) {
      for (int i = 0; i < regErrors.size(); i++) {
        final @Nullable String source = regErrors.getString(i);
        if (source == null) {
          continue;
        }
        try {
          regexes.add(Pattern.compile(source));
        } catch (PatternSyntaxException e) {
          logger.log(SentryLevel.WARNING, "Skipping invalid ignoreErrors regex: " + source, e);
        }
      }
    }

    if (strings.isEmpty() && regexes.isEmpty()) {
      return null;
    }
    return new RNSentryIgnoreErrors(strings, regexes);
  }

  boolean isIgnored(@NotNull SentryEvent event) {
    for (String text : possibleMessages(event)) {
      if (matches(text)) {
        return true;
      }
    }
    return false;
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
