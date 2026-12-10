const baseUrl = 'https://sentry.io/api/0/projects/sentry-sdks/sentry-react-native';

const RETRY_COUNT = 600;
const RETRY_INTERVAL = 1000;
// Symbolication is part of event processing, so a resolved frame is normally there on the first read.
const SYMBOLICATION_RETRY_COUNT = 60;
// Processing errors that mean the frame will never be resolved.
const SOURCE_MAP_ERRORS = ['js_no_source', 'js_invalid_source', 'js_invalid_sourcemap_location'];
const requestHeaders = { 'Authorization': `Bearer ${sentryAuthToken}` }

function sleep(ms) {
  // Maestro's GraalJS runtime has no setTimeout/Promise, so instead of
  //   return new Promise(resolve => setTimeout(resolve, ms));
  // we busy-wait.
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // console.log(`Sleeping for ${until - Date.now()} ms`);
    try {
      http.get('http://127.0.0.1:1');
    } catch (e) {
      // Ignore
    }
  }
}

// `incomplete` is optional: `isIncomplete(body)` tells that a successful response isn't final yet. It is
// fetched again up to `retryCount` times, and then the last body is returned as it is.
function fetchFromSentry(url, incomplete) {
  console.log(`Fetching ${url}`);
  let retries = 0;
  let incompleteRetries = 0;
  const shouldRetry = (response) => {
    switch (response.status) {
      case 200:
        if (incomplete && incomplete.isIncomplete(response.body) && incompleteRetries++ < incomplete.retryCount) {
          console.log(`Response is not final yet, retrying: ${incompleteRetries}/${incomplete.retryCount}`);
          return true;
        }
        return false;
      case 403:
        throw new Error(`Could not fetch ${url}: ${response.status} | ${response.body}`);
      default:
        if (retries++ < RETRY_COUNT) {
          console.log(`Request failed (HTTP ${response.status}), retrying: ${retries}/${RETRY_COUNT}`);
          return true;
        }
        throw new Error(`Could not fetch ${url} within retry limit: ${response.status} | ${response.body}`);
    }
  }

  while (true) {
    const response = http.get(url, { headers: requestHeaders })
    if (!shouldRetry(response)) {
      console.log(`Received HTTP ${response.status}: body length ${response.body.length}`);
      return response.body;
    }
    sleep(RETRY_INTERVAL);
  }
};

// The test screen that throws. Its frame is picked by path, not by `in_app`, which the server decides.
const TEST_SCREEN_FILE = 'EndToEndTests';

function testScreenFrame(event) {
  const exceptions = (event.exception && event.exception.values) || [];
  const exception = exceptions[exceptions.length - 1];
  const frames = (exception && exception.stacktrace && exception.stacktrace.frames) || [];
  // Frames are ordered from the oldest call to the newest.
  for (let i = frames.length - 1; i >= 0; i--) {
    if (`${frames[i].abs_path || ''} ${frames[i].filename || ''}`.includes(TEST_SCREEN_FILE)) {
      return frames[i];
    }
  }
  // Not symbolicated, so no frame names the test screen: take the newest frame, and the assertions report why.
  return frames[frames.length - 1];
}

function processingErrorTypes(event) {
  return (event.errors || []).map((error) => error.type);
}

function isSymbolicationPending(body) {
  const event = json(body);
  const frame = testScreenFrame(event);
  const hasSourceMapError = processingErrorTypes(event).some((type) => SOURCE_MAP_ERRORS.includes(type));
  return !hasSourceMapError && !(frame && frame.context_line);
}

function setOutput(data) {
  for (const [key, value] of Object.entries(data)) {
    console.log(`Setting output.${key} = '${value}'`);
    output[key] = value;
  }
}

// Note: "fetch", "id", "eventId", etc. are script inputs, see for example assertEventIdIVisible.yml
switch (fetch) {
  case 'event': {
    const data = json(fetchFromSentry(`${baseUrl}/events/${id}/json/`));
    setOutput({ eventId: data.event_id });
    break;
  }
  case 'symbolicatedFrame': {
    // Describes the test screen's frame of the exception as Sentry stored it, for assertSymbolicated.yml.
    const event = json(fetchFromSentry(`${baseUrl}/events/${id}/json/`, {
      isIncomplete: isSymbolicationPending,
      retryCount: SYMBOLICATION_RETRY_COUNT,
    }));
    const frame = testScreenFrame(event);
    if (!frame) {
      throw new Error(`Event ${id} has no exception frame`);
    }
    setOutput({
      filename: frame.filename,
      absPath: frame.abs_path,
      lineNo: frame.lineno,
      hasSourceContext: !!frame.context_line,
      processingErrors: processingErrorTypes(event).join(','),
    });
    break;
  }
  case 'replay': {
    // The replay_id is set by the SDK on the event before sending (in
    // contexts.replay.replay_id or _dsc.replay_id). It should be present
    // when the event is fetched from the API.
    const event = json(fetchFromSentry(`${baseUrl}/events/${eventId}/json/`));
    const rawReplayId = (event.contexts && event.contexts.replay && event.contexts.replay.replay_id)
      || (event._dsc && event._dsc.replay_id);
    if (!rawReplayId) {
      throw new Error('replay_id not available on the event');
    }
    const replayId = rawReplayId.replace(/\-/g, '');
    const replay = json(fetchFromSentry(`${baseUrl}/replays/${replayId}/`));
    const segment = fetchFromSentry(`${baseUrl}/replays/${replayId}/videos/0/`);

    setOutput({
      replayId: replay.data.id,
      replayDuration: replay.data.duration,
      replaySegments: replay.data.count_segments,
      replayCodec: segment.slice(4, 12)
    });
    break;
  }
  case 'replayById': {
    // Assert a replay directly by its id, without going through an event. Used
    // by the flush path (startBuffering() + flush()), where the app surfaces
    // getReplay().getReplayId() itself, so no error event carries a replay_id.
    const normalizedReplayId = replayId.replace(/\-/g, '');
    const replay = json(fetchFromSentry(`${baseUrl}/replays/${normalizedReplayId}/`));
    const segment = fetchFromSentry(`${baseUrl}/replays/${normalizedReplayId}/videos/0/`);

    setOutput({
      replayId: replay.data.id,
      replayDuration: replay.data.duration,
      replaySegments: replay.data.count_segments,
      replayCodec: segment.slice(4, 12)
    });
    break;
  }
  case 'noReplay': {
    // Inverse of 'replay': assert the event carries NO replay association, i.e.
    // recording was not active when it was captured (e.g. after stop()). Used to
    // prove a runtime control actually halted recording, not just that it did
    // not crash.
    const event = json(fetchFromSentry(`${baseUrl}/events/${eventId}/json/`));
    const rawReplayId = (event.contexts && event.contexts.replay && event.contexts.replay.replay_id)
      || (event._dsc && event._dsc.replay_id);
    if (rawReplayId) {
      throw new Error(`Expected no replay on the event, but found replay_id ${rawReplayId}`);
    }
    setOutput({ noReplay: true });
    break;
  }
  default:
    throw new Error(`Unknown "fetch" value: '${fetch}'`);
}
