import type { Breadcrumb, BreadcrumbHint, SentryWrappedXMLHttpRequest, XhrBreadcrumbHint } from '@sentry/core';

import { dropUndefinedKeys } from '@sentry/core';

import type { NetworkBody, RequestBody, ResolvedNetworkOptions } from './networkUtils';

import {
  decodeUtf8,
  filterHeaders,
  getBodySize,
  getBodyString,
  isBlobDecodeError,
  isTextLikeContentType,
  MAX_UTF8_SEQUENCE_BYTES,
  NETWORK_BODY_MAX_SIZE,
  NETWORK_BODY_READ_TIMEOUT_MS,
  parseAllResponseHeaders,
  parseContentLengthHeader,
  readBlobAsText,
  shouldCaptureNetworkDetails,
} from './networkUtils';

interface NetworkBreadcrumbSide {
  body?: string;
  headers?: Record<string, string>;
  _meta?: { warnings: string[] };
}

/**
 * Hint key carrying the result of `resolveXhrResponseBody` for a breadcrumb
 * whose binary (Blob / ArrayBuffer) response body was read asynchronously. When
 * present, enrichment reads the body and all request / response metadata from
 * this snapshot instead of the live `xhr`, which may have been reused or cleared
 * by the time the read settles.
 */
export const REPLAY_RESOLVED_RESPONSE_BODY_HINT_KEY = '__mobile_replay_resolved_response_body__';

/**
 * An asynchronously resolved response body plus the request / response
 * metadata snapshotted synchronously at the time the read was started.
 */
export interface ResolvedXhrResponse {
  body: NetworkBody;
  requestHeaders: Record<string, string> | undefined;
  rawResponseHeaders: string | null;
  responseBodySize: number | undefined;
}

type ResolvedBodyCarrier = { [REPLAY_RESOLVED_RESPONSE_BODY_HINT_KEY]?: ResolvedXhrResponse };

const DEFAULT_NETWORK_OPTIONS: ResolvedNetworkOptions = {
  allowUrls: [],
  denyUrls: [],
  captureBodies: false,
  requestHeaders: [],
  responseHeaders: [],
};

/**
 * Build a `beforeAddBreadcrumb` handler that enriches XHR breadcrumbs with
 * network details (sizes always; headers/bodies for URLs matching the allow
 * list and not the deny list) for the Mobile Replay network tab.
 */
export function makeEnrichXhrBreadcrumbsForMobileReplay(
  networkOptions: ResolvedNetworkOptions,
): (breadcrumb: Breadcrumb, hint: BreadcrumbHint | undefined) => void {
  return (breadcrumb, hint) => enrichXhrBreadcrumb(breadcrumb, hint, networkOptions);
}

/**
 * Enrich an XHR breadcrumb with additional data for Mobile Replay network tab.
 * Preserves the legacy behaviour: sizes only, no headers/bodies.
 */
export function enrichXhrBreadcrumbsForMobileReplay(breadcrumb: Breadcrumb, hint: BreadcrumbHint | undefined): void {
  enrichXhrBreadcrumb(breadcrumb, hint, DEFAULT_NETWORK_OPTIONS);
}

function enrichXhrBreadcrumb(
  breadcrumb: Breadcrumb,
  hint: BreadcrumbHint | undefined,
  networkOptions: ResolvedNetworkOptions,
): void {
  if (breadcrumb.category !== 'xhr' || !hint) {
    return;
  }

  const xhrHint = hint as Partial<XhrHint>;
  if (!xhrHint.xhr) {
    return;
  }

  const { input, xhr } = xhrHint;

  // The hint timestamps come from `timestampInSeconds()` (performance clock), while
  // `breadcrumb.timestamp` comes from `Date.now()`. The native SDKs select breadcrumbs
  // for a segment by `breadcrumb.timestamp` but emit the rrweb span with the data
  // timestamps, so a drift between the two clocks (device sleep, NTP correction)
  // places the network span minutes away from the rest of the replay. Keep only the
  // request duration from the hint and anchor it to the breadcrumb clock.
  const endTimestamp = breadcrumb.timestamp !== undefined ? breadcrumb.timestamp * 1000 : Date.now();
  const duration =
    xhrHint.startTimestamp !== undefined && xhrHint.endTimestamp !== undefined
      ? Math.max(0, xhrHint.endTimestamp - xhrHint.startTimestamp)
      : 0;
  const startTimestamp = endTimestamp - duration;

  // An asynchronously resolved snapshot taken while the xhr was still current —
  // read from it, never from the (possibly reused) live xhr.
  const resolved = (hint as ResolvedBodyCarrier)[REPLAY_RESOLVED_RESPONSE_BODY_HINT_KEY];

  const reqSize = getBodySize(input);
  const resSize = resolved ? resolved.responseBodySize : _getXhrResponseBodySize(xhr);

  let request: NetworkBreadcrumbSide | undefined;
  let response: NetworkBreadcrumbSide | undefined;

  const url = typeof breadcrumb.data?.url === 'string' ? breadcrumb.data.url : undefined;

  if (shouldCaptureNetworkDetails(url, networkOptions)) {
    request = _buildRequestDetails(
      input,
      resolved ? resolved.requestHeaders : xhr.__sentry_xhr_v3__?.request_headers,
      networkOptions,
      url!,
    );
    response = _buildResponseDetails(xhr, networkOptions, resolved, url!);
  }

  breadcrumb.data = dropUndefinedKeys({
    start_timestamp: startTimestamp,
    end_timestamp: endTimestamp,
    request_body_size: reqSize,
    response_body_size: resSize,
    ...breadcrumb.data,
    request,
    response,
  });
}

function _buildRequestDetails(
  input: RequestBody | undefined,
  requestHeaders: Record<string, string> | undefined,
  networkOptions: ResolvedNetworkOptions,
  url: string,
): NetworkBreadcrumbSide | undefined {
  const headers = filterHeaders(requestHeaders, networkOptions.requestHeaders);

  let body: NetworkBody | undefined;
  if (networkOptions.captureBodies) {
    body = _scrubBody(getBodyString(input), networkOptions, url, 'request');
  }

  return _toBreadcrumbSide(headers, body);
}

function _buildResponseDetails(
  xhr: XMLHttpRequest & SentryWrappedXMLHttpRequest,
  networkOptions: ResolvedNetworkOptions,
  resolved: ResolvedXhrResponse | undefined,
  url: string,
): NetworkBreadcrumbSide | undefined {
  const rawHeaders = resolved ? resolved.rawResponseHeaders : _getAllResponseHeaders(xhr);
  const headers = filterHeaders(parseAllResponseHeaders(rawHeaders), networkOptions.responseHeaders);

  let body: NetworkBody | undefined;
  if (networkOptions.captureBodies) {
    body = _scrubBody(resolved ? resolved.body : _getResponseBodyString(xhr), networkOptions, url, 'response');
  }

  return _toBreadcrumbSide(headers, body);
}

function _scrubBody(
  body: NetworkBody | undefined,
  options: ResolvedNetworkOptions,
  url: string,
  type: 'request' | 'response',
): NetworkBody | undefined {
  if (!options.beforeNetworkBody || body?.body === undefined) {
    return body;
  }
  if (body._meta?.warnings?.includes('MAX_BODY_SIZE_EXCEEDED')) {
    return { _meta: body._meta };
  }
  try {
    const scrubbed = options.beforeNetworkBody(body.body, { url, type });
    if (typeof scrubbed !== 'string') {
      return undefined;
    }
    if (scrubbed.length > NETWORK_BODY_MAX_SIZE) {
      return { _meta: { warnings: ['MAX_BODY_SIZE_EXCEEDED'] } };
    }
    return { ...body, body: scrubbed };
  } catch {
    return undefined;
  }
}
function _getAllResponseHeaders(xhr: XMLHttpRequest): string | null {
  try {
    return xhr.getAllResponseHeaders();
  } catch {
    // some environments may throw before the request is complete
    return null;
  }
}

function _getXhrResponseBodySize(xhr: XMLHttpRequest): number | undefined {
  const contentLength = xhr.getResponseHeader('content-length');
  return contentLength ? parseContentLengthHeader(contentLength) : _getBodySize(xhr.response, xhr.responseType);
}

function _toBreadcrumbSide(
  headers: Record<string, string> | undefined,
  body: NetworkBody | undefined,
): NetworkBreadcrumbSide | undefined {
  const side: NetworkBreadcrumbSide = {};
  if (headers) {
    side.headers = headers;
  }
  if (body?.body !== undefined) {
    side.body = body.body;
  }
  if (body?._meta) {
    side._meta = body._meta;
    // Native converters strip `_meta` before forwarding the side to the rrweb
    // span (the native replay SDKs don't know about it). Materialize a
    // placeholder `body` whenever we have a warning but no concrete body so
    // the signal (e.g. UNPARSEABLE_BODY_TYPE) still surfaces in Session
    // Replay instead of being silently dropped natively.
    if (side.body === undefined) {
      side.body = `[${body._meta.warnings.join(', ')}]`;
    }
  }
  return Object.keys(side).length > 0 ? side : undefined;
}

function _getResponseBodyString(xhr: XMLHttpRequest): NetworkBody | undefined {
  try {
    if (xhr.responseType === '' || xhr.responseType === 'text') {
      // responseText only exists for text/empty responseType
      return getBodyString(xhr.responseText);
    }
    if (xhr.responseType === 'json') {
      return getBodyString(xhr.response);
    }
    if (xhr.response == null) {
      return undefined;
    }
    // For 'blob' / 'arraybuffer' / 'document' we don't attempt to inline binary data.
    return { _meta: { warnings: ['UNPARSEABLE_BODY_TYPE'] } };
  } catch {
    return { _meta: { warnings: ['UNPARSEABLE_BODY_TYPE'] } };
  }
}

type XhrHint = XhrBreadcrumbHint & {
  xhr: XMLHttpRequest & SentryWrappedXMLHttpRequest;
  input?: RequestBody;
};

/**
 * Whether this xhr breadcrumb's response body can only be captured asynchronously:
 * a binary responseType (`blob` / `arraybuffer`) holding a text-like payload, for
 * an allow-listed URL with body capture enabled. React Native's `fetch` polyfill
 * always uses responseType `blob`, so every `fetch` response takes this path.
 */
export function shouldCaptureResponseBodyAsync(
  breadcrumb: Breadcrumb,
  hint: BreadcrumbHint | undefined,
  networkOptions: ResolvedNetworkOptions,
): hint is XhrHint {
  if (breadcrumb.category !== 'xhr' || !hint) {
    return false;
  }
  if ((hint as ResolvedBodyCarrier)[REPLAY_RESOLVED_RESPONSE_BODY_HINT_KEY] !== undefined) {
    // already resolved — nothing left to read asynchronously
    return false;
  }
  const xhr = (hint as Partial<XhrHint>).xhr;
  if (!xhr || (xhr.responseType !== 'blob' && xhr.responseType !== 'arraybuffer') || xhr.response == null) {
    return false;
  }
  if (!networkOptions.captureBodies) {
    return false;
  }
  const url = typeof breadcrumb.data?.url === 'string' ? breadcrumb.data.url : undefined;
  if (!shouldCaptureNetworkDetails(url, networkOptions)) {
    return false;
  }
  let contentType: string | null = null;
  try {
    contentType = xhr.getResponseHeader('content-type');
  } catch {
    // ignore — treated as non-text below
  }
  return isTextLikeContentType(contentType);
}

/**
 * Read the body of a binary (`blob` / `arraybuffer`) XHR response and serialize
 * it like a text body (size cap + truncation warning), together with the
 * request / response metadata snapshotted synchronously — by the time the body
 * read settles, the xhr may have been reused or cleared, so the enriched
 * breadcrumb must not read from it again. Resolves the body to an
 * UNPARSEABLE_BODY_TYPE warning on read failure or timeout — never rejects.
 */
export async function resolveXhrResponseBody(
  xhr: XMLHttpRequest & SentryWrappedXMLHttpRequest,
): Promise<ResolvedXhrResponse> {
  let requestHeaders: Record<string, string> | undefined;
  let rawResponseHeaders: string | null = null;
  let responseBodySize: number | undefined;
  try {
    requestHeaders = xhr.__sentry_xhr_v3__?.request_headers;
    rawResponseHeaders = _getAllResponseHeaders(xhr);
    responseBodySize = _getXhrResponseBodySize(xhr);
  } catch {
    // keep the defaults — the metadata snapshot is best-effort
  }
  return { body: await _readBinaryResponseBody(xhr), requestHeaders, rawResponseHeaders, responseBodySize };
}

/**
 * Build a copy of an already-enriched xhr breadcrumb with its network details
 * rebuilt from an asynchronously resolved response body.
 *
 * The original breadcrumb is left untouched: it is already on the JavaScript
 * scope (and possibly attached to events), and the normalized copy the scope
 * holds is a different object anyway. The returned breadcrumb is meant to be
 * forwarded to the native SDKs, which is what feeds the Replay network tab.
 */
export function buildResolvedNetworkBreadcrumb(
  breadcrumb: Breadcrumb,
  hint: BreadcrumbHint,
  resolved: ResolvedXhrResponse,
  networkOptions: ResolvedNetworkOptions,
): Breadcrumb {
  const data = { ...breadcrumb.data };
  // Drop the details built from the synchronous pass so they are rebuilt from
  // the snapshot rather than merged with it.
  delete data.request;
  delete data.response;

  const enriched: Breadcrumb = { ...breadcrumb, data };
  enrichXhrBreadcrumb(enriched, { ...hint, [REPLAY_RESOLVED_RESPONSE_BODY_HINT_KEY]: resolved }, networkOptions);
  return enriched;
}

async function _readBinaryResponseBody(xhr: XMLHttpRequest): Promise<NetworkBody> {
  try {
    if (xhr.responseType === 'blob') {
      const blob = xhr.response as Blob;
      const truncated = blob.size > NETWORK_BODY_MAX_SIZE;
      if (!truncated) {
        return _toCappedBody(await readBlobAsText(blob, NETWORK_BODY_READ_TIMEOUT_MS), false);
      }
      // Slice before reading so a huge payload is never fully read into memory.
      return _toCappedBody(await _readCappedBlobAsText(blob), true);
    }
    if (xhr.responseType === 'arraybuffer') {
      const buffer = xhr.response as ArrayBuffer;
      const truncated = buffer.byteLength > NETWORK_BODY_MAX_SIZE;
      const bytes = new Uint8Array(buffer, 0, truncated ? NETWORK_BODY_MAX_SIZE : buffer.byteLength);
      return _toCappedBody(decodeUtf8(bytes), truncated);
    }
  } catch {
    // fall through to the unparseable marker
  }
  return { _meta: { warnings: ['UNPARSEABLE_BODY_TYPE'] } };
}

/**
 * Read the first `NETWORK_BODY_MAX_SIZE` bytes of an oversized blob as text.
 *
 * A byte slice can cut a multi-byte UTF-8 sequence in half, and iOS then fails to
 * decode the whole chunk rather than substituting a replacement character. Retry
 * with a shorter slice in that case: a UTF-8 sequence spans at most
 * `MAX_UTF8_SEQUENCE_BYTES` bytes, so dropping up to that many trailing bytes is
 * guaranteed to land on a character boundary. Only decode failures are retried —
 * timeouts and read errors propagate immediately.
 */
async function _readCappedBlobAsText(blob: Blob): Promise<string> {
  let lastError: unknown;
  for (let dropped = 0; dropped < MAX_UTF8_SEQUENCE_BYTES; dropped++) {
    try {
      return await readBlobAsText(blob.slice(0, NETWORK_BODY_MAX_SIZE - dropped), NETWORK_BODY_READ_TIMEOUT_MS);
    } catch (error) {
      lastError = error;
      if (!isBlobDecodeError(error)) {
        throw error;
      }
    }
  }
  throw lastError;
}

function _toCappedBody(text: string, truncated: boolean): NetworkBody {
  // The byte cap above already keeps `text` at or below the char cap
  // (UTF-8 is at least one byte per char), so only the warning is left to add.
  const body = getBodyString(text) ?? { body: text };
  if (truncated) {
    return { ...body, _meta: { warnings: [...(body._meta?.warnings ?? []), 'MAX_BODY_SIZE_EXCEEDED'] } };
  }
  return body;
}

function _getBodySize(
  body: XMLHttpRequest['response'],
  responseType: XMLHttpRequest['responseType'],
): number | undefined {
  try {
    const bodyStr = responseType === 'json' && body && typeof body === 'object' ? JSON.stringify(body) : body;
    return getBodySize(bodyStr);
  } catch {
    return undefined;
  }
}
