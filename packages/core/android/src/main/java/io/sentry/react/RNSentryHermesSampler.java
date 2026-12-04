package io.sentry.react;

import com.facebook.hermes.instrumentation.HermesSamplingProfiler;
import io.sentry.ScopesAdapter;
import io.sentry.SentryLevel;
import java.io.File;
import java.io.FileWriter;
import java.io.IOException;
import java.io.Writer;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import org.jetbrains.annotations.NotNull;
import org.jetbrains.annotations.Nullable;
import org.jetbrains.annotations.TestOnly;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * The Hermes sampling profiler is global to the process. Profiling and JS hang samples share one
 * lock, so they never enable or disable the sampler under each other.
 *
 * <p>The sampler must be off before React Native destroys the JS thread, because Hermes releases
 * before the fix for https://github.com/facebook/hermes/issues/1853 call {@code pthread_kill} on
 * the exited thread and abort the process.
 */
final class RNSentryHermesSampler {
  interface Profiler {
    void enable();

    void disable();

    void dumpSampledTraceToFile(@NotNull String path);
  }

  private static final Object lock = new Object();

  private static final @NotNull Profiler hermesProfiler =
      new Profiler() {
        @Override
        public void enable() {
          HermesSamplingProfiler.enable();
        }

        @Override
        public void disable() {
          HermesSamplingProfiler.disable();
        }

        @Override
        public void dumpSampledTraceToFile(final @NotNull String path) {
          HermesSamplingProfiler.dumpSampledTraceToFile(path);
        }
      };

  private static @NotNull Profiler profiler = hermesProfiler;

  private static boolean isProfiling = false;

  // Hermes clears its samples on every dump, so the traces dumped for hangs during a profile are
  // kept here and merged into the profile when it stops.
  private static final @NotNull List<String> profileTraces = new ArrayList<>();

  /** A Hermes trace. A profile trace starts before the hang, so its newest samples show it. */
  static final class Trace {
    final @NotNull String json;
    final boolean fromProfile;

    Trace(final @NotNull String json, final boolean fromProfile) {
      this.json = json;
      this.fromProfile = fromProfile;
    }
  }

  private RNSentryHermesSampler() {}

  static void startProfiling() {
    synchronized (lock) {
      profileTraces.clear();
      // The sampler has no state introspection, so flush a leaked registration first.
      profiler.disable();
      profiler.enable();
      isProfiling = true;
    }
  }

  /**
   * Stops the profile and returns its trace file. The sampler is off even when creating the file
   * fails, and no JS hang sample can replace the profile samples before the dump.
   */
  static @NotNull File stopProfiling(final @NotNull File cacheDir) throws IOException {
    synchronized (lock) {
      isProfiling = false;
      final List<String> traces = new ArrayList<>(profileTraces);
      profileTraces.clear();
      profiler.disable();
      final File trace = File.createTempFile("sampling-profiler-trace", ".cpuprofile", cacheDir);
      profiler.dumpSampledTraceToFile(trace.getPath());
      if (!traces.isEmpty()) {
        traces.add(RNSentryModuleImpl.readStringFromFile(trace));
        try {
          writeStringToFile(trace, mergeTraces(traces));
        } catch (JSONException e) {
          // The profile keeps only the samples after the last hang.
          ScopesAdapter.getInstance()
              .getOptions()
              .getLogger()
              .log(SentryLevel.WARNING, "Failed to merge the Hermes traces of the JS hangs.", e);
        }
      }
      return trace;
    }
  }

  /** Disables the sampler without a dump, for example when the React instance is destroyed. */
  static void disableProfiling() {
    synchronized (lock) {
      isProfiling = false;
      profileTraces.clear();
      profiler.disable();
    }
  }

  /**
   * Samples the JS thread for up to {@code durationMs} and returns the trace. An interrupt ends the
   * sample early. While a profile runs, returns its samples at once and adds them to the profile
   * when it stops. Returns null when Hermes fails.
   */
  static @Nullable Trace sample(final long durationMs, final @NotNull File cacheDir) {
    synchronized (lock) {
      if (isProfiling) {
        return dumpProfile(cacheDir);
      }
      File trace = null;
      boolean enabled = false;
      try {
        trace = File.createTempFile("sentry-js-hang", ".cpuprofile", cacheDir);
        profiler.enable();
        enabled = true;
        try {
          // Holds the lock, so a profile cannot start in the middle of the sample.
          Thread.sleep(durationMs);
        } catch (InterruptedException e) {
          Thread.currentThread().interrupt();
        }
        profiler.disable();
        enabled = false;
        profiler.dumpSampledTraceToFile(trace.getPath());
        return new Trace(RNSentryModuleImpl.readStringFromFile(trace), false);
      } catch (Throwable e) { // NOPMD - We don't want to crash in any case
        return null;
      } finally {
        if (enabled) {
          disableQuietly();
        }
        if (trace != null) {
          trace.delete();
        }
      }
    }
  }

  /** The profile keeps the sampler on, so its newest samples already show the hang. */
  private static @Nullable Trace dumpProfile(final @NotNull File cacheDir) {
    File file = null;
    try {
      file = File.createTempFile("sentry-js-hang", ".cpuprofile", cacheDir);
      profiler.dumpSampledTraceToFile(file.getPath());
      final String trace = RNSentryModuleImpl.readStringFromFile(file);
      profileTraces.add(trace);
      return new Trace(trace, true);
    } catch (Throwable e) { // NOPMD - We don't want to crash in any case
      return null;
    } finally {
      if (file != null) {
        file.delete();
      }
    }
  }

  /**
   * Joins Hermes traces in time order. Each trace numbers its stack frames from the start, so the
   * frame ids of every trace are moved past the ids of the traces before it.
   */
  static @NotNull String mergeTraces(final @NotNull List<String> traces) throws JSONException {
    @Nullable JSONObject merged = null;
    final JSONArray samples = new JSONArray();
    final JSONObject stackFrames = new JSONObject();
    long nextFrameId = 0;
    for (final String trace : traces) {
      final JSONObject profile = new JSONObject(trace);
      if (merged == null) {
        merged = profile;
      }
      final long offset = nextFrameId;
      final @Nullable JSONArray profileSamples = profile.optJSONArray("samples");
      for (int i = 0; profileSamples != null && i < profileSamples.length(); i++) {
        final JSONObject sample = new JSONObject(profileSamples.getJSONObject(i).toString());
        sample.put("sf", sample.getLong("sf") + offset);
        samples.put(sample);
      }
      final @Nullable JSONObject frames = profile.optJSONObject("stackFrames");
      if (frames == null) {
        continue;
      }
      final Iterator<String> frameIds = frames.keys();
      while (frameIds.hasNext()) {
        final String frameId = frameIds.next();
        final JSONObject frame = new JSONObject(frames.getJSONObject(frameId).toString());
        if (frame.has("parent")) {
          frame.put("parent", frame.getLong("parent") + offset);
        }
        final long movedId = Long.parseLong(frameId) + offset;
        stackFrames.put(String.valueOf(movedId), frame);
        nextFrameId = Math.max(nextFrameId, movedId + 1);
      }
    }
    if (merged == null) {
      return traces.get(traces.size() - 1);
    }
    merged.put("samples", samples);
    merged.put("stackFrames", stackFrames);
    return merged.toString();
  }

  private static void writeStringToFile(final @NotNull File file, final @NotNull String text)
      throws IOException {
    try (Writer writer = new FileWriter(file)) {
      writer.write(text);
    }
  }

  private static void disableQuietly() {
    try {
      profiler.disable();
    } catch (Throwable ignored) { // NOPMD - Best-effort cleanup.
    }
  }

  /** Replaces the Hermes sampler in tests. Null restores it. */
  @TestOnly
  static void setProfiler(final @Nullable Profiler testProfiler) {
    synchronized (lock) {
      profiler = testProfiler != null ? testProfiler : hermesProfiler;
      isProfiling = false;
      profileTraces.clear();
    }
  }
}
