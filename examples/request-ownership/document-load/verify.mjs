import assert from 'node:assert/strict';
import { requestPhases } from './fixture.mjs';

const fixtureLog = (phase) => `fixture:${phase}`;
const attribute = (row, key) =>
  row.attributes?.find((item) => item.key === key)?.value.stringValue;
const ids = ({ traceId, spanId, parentSpanId }) => ({
  traceId,
  spanId,
  parentSpanId,
});
const link = ({ traceId, spanId }) => ({ traceId, spanId });
const emptyLink = { traceId: null, spanId: null };
const header = ({ traceId, spanId }) => `00-${traceId}-${spanId}-01`;

function one(rows, match, label) {
  const matches = rows.filter(match);
  assert.equal(matches.length, 1, label);
  return matches[0];
}

function decodeOtlp(otlp) {
  const spans = [];
  const logs = [];
  for (const { endpoint, payload, contentType } of otlp) {
    assert.match(contentType, /^application\/json\b/, endpoint);
    for (const resource of payload.resourceSpans ?? []) {
      assert.equal(endpoint, '/v1/traces');
      for (const { scope, spans: entries } of resource.scopeSpans) {
        for (const span of entries) {
          spans.push({
            service: attribute(resource.resource, 'service.name'),
            startTimeUnixNano: span.startTimeUnixNano,
            scope: scope.name,
            name: span.name,
            kind: span.kind,
            url: attribute(span, 'url.full'),
            traceId: span.traceId,
            spanId: span.spanId,
            parentSpanId: span.parentSpanId || null,
          });
        }
      }
    }
    for (const resource of payload.resourceLogs ?? []) {
      assert.equal(endpoint, '/v1/logs');
      for (const { scope, logRecords } of resource.scopeLogs) {
        for (const log of logRecords) {
          logs.push({
            service: attribute(resource.resource, 'service.name'),
            scope: scope.name,
            eventName: log.eventName,
            url: attribute(log, 'url.full') ?? null,
            body: log.body?.stringValue ?? null,
            traceId: log.traceId || null,
            spanId: log.spanId || null,
          });
        }
      }
    }
  }
  return { spans, logs };
}

function sameRecords(browser, received) {
  const by = (rows) => rows.map((row) => JSON.stringify(row)).sort();
  assert.deepEqual(by(browser), by(received.map(({ service, ...row }) => row)));
}

export function verify({ mode, origin, browser, consoleMessages, wire, otlp }) {
  const base = `/case/${mode}`;
  const urls = (phase) => origin + base + (phase ? `/${phase}` : '');
  const inbound = (phase) =>
    one(wire, (row) => origin + row.path === urls(phase), `HTTP ${phase}`);
  const received = decodeOtlp(otlp);
  const browserSpans = received.spans.filter(
    (row) => row.service === 'fixture-browser',
  );
  const serverSpans = received.spans.filter(
    (row) => row.service === 'fixture-server',
  );

  assert.equal(wire.length, 1 + requestPhases.length);
  assert.equal(received.spans.length, 10);
  assert.equal(browserSpans.length, 3);
  assert.equal(serverSpans.length, 7);
  assert.equal(received.logs.length, 9);
  assert.ok(received.logs.every((row) => row.service === 'fixture-browser'));
  // API SpanKind is zero-based. OTLP reserves zero for UNSPECIFIED.
  sameRecords(
    browser.spans,
    browserSpans.map(({ startTimeUnixNano, ...span }) => ({
      ...span,
      kind: span.kind - 1,
    })),
  );
  sameRecords(browser.logs, received.logs);
  for (const row of wire) {
    const span = one(
      serverSpans,
      (entry) => entry.url === origin + row.path,
      row.path,
    );
    assert.equal(span.kind, 2, 'OTLP SERVER kind');
    assert.deepEqual(ids(span), row.serverSpan, row.path);
  }
  const distinct = new Set(
    received.spans.map((row) => `${row.traceId}/${row.spanId}`),
  );
  assert.equal(distinct.size, received.spans.length, 'duplicate span IDs');
  for (const row of received.spans) {
    if (row.parentSpanId) {
      assert.ok(
        distinct.has(`${row.traceId}/${row.parentSpanId}`),
        `missing span parent for ${row.url}`,
      );
    }
  }
  for (const row of received.logs) {
    if (row.traceId || row.spanId) {
      assert.ok(
        distinct.has(`${row.traceId}/${row.spanId}`),
        `missing span for ${row.eventName}`,
      );
    }
  }

  const docWire = inbound();
  assert.equal(
    docWire.receivedTraceparent,
    null,
    'document HTTP request traceparent',
  );
  assert.equal(
    docWire.serverSpan.parentSpanId,
    null,
    'server document span parent',
  );
  const document = one(
    browserSpans,
    (row) => row.name === 'documentLoad',
    'documentLoad span',
  );
  assert.equal(document.kind, 1, 'OTLP INTERNAL kind');
  assert.equal(document.url, urls());
  const navigation = one(
    received.logs,
    (row) => row.eventName === 'browser.navigation_timing',
    'navigation timing',
  );
  assert.equal(navigation.url, urls());
  assert.deepEqual(link(navigation), link(document), 'navigation timing IDs');
  if (mode === 'known') {
    assert.equal(browser.metaTraceparent, header(docWire.serverSpan));
    assert.equal(browser.metaTraceparent, docWire.htmlMetaTraceparent);
    assert.equal(document.traceId, docWire.serverSpan.traceId);
    assert.equal(document.parentSpanId, docWire.serverSpan.spanId);
  } else {
    assert.equal(browser.metaTraceparent, null);
    assert.equal(docWire.htmlMetaTraceparent, null);
    assert.notEqual(document.traceId, docWire.serverSpan.traceId);
    assert.equal(document.parentSpanId, null);
  }

  const markers = ['pre-sdk', 'pre-load', 'post-load'].map(fixtureLog);
  assert.deepEqual(consoleMessages, markers, 'Chrome console markers');
  const consoleLogs = received.logs.filter(
    (row) => row.eventName === 'browser.console',
  );
  assert.deepEqual(
    consoleLogs.map((row) => row.body).sort(),
    markers.slice(1).sort(),
    'exported console',
  );
  for (const row of consoleLogs) {
    assert.deepEqual(link(row), emptyLink, row.body);
  }

  const start = (phase) => browser.stages[phase].time;
  const end = (phase) => browser.stages[`${phase}-done`].time;
  const navigationEntry = one(
    browser.navigation,
    () => true,
    'native navigation entry',
  );
  const { loadEventStart, loadEventEnd } = navigationEntry;
  assert.ok(
    loadEventStart > 0 && loadEventEnd >= loadEventStart,
    'completed load event',
  );
  assert.ok(
    start('pre-sdk') <= end('pre-sdk') &&
      end('pre-sdk') <= start('sdk-started'),
    'pre-SDK order',
  );
  assert.ok(
    start('sdk-started') <= start('pre-load') &&
      end('pre-load') <= loadEventStart,
    'pre-load order',
  );
  assert.ok(
    start('post-load') >= loadEventEnd &&
      start('post-load-image') >= end('post-load'),
    'post-load order',
  );
  assert.equal(
    browser.spanStarts.length,
    browserSpans.length,
    'browser span start count',
  );
  const documentStart = one(
    browser.spanStarts,
    (row) => row.name === 'documentLoad',
    'documentLoad creation',
  );
  assert.deepEqual(link(documentStart), link(document));
  assert.ok(
    documentStart.observedAt >= loadEventStart &&
      documentStart.observedAt <= loadEventEnd,
    'documentLoad created during load',
  );
  const documentTimestamp =
    Number(BigInt(document.startTimeUnixNano) / 1000n) / 1000;
  assert.ok(
    Math.abs(
      documentTimestamp - (browser.timeOrigin + navigationEntry.fetchStart),
    ) < 1,
    'documentLoad timestamp is backdated to navigation fetchStart',
  );

  const requests = requestPhases.map((phase) => {
    const timing = one(
      received.logs,
      (row) =>
        row.eventName === 'browser.resource_timing' && row.url === urls(phase),
      `resource timing ${phase}`,
    );
    const nativeEntry = one(
      browser.resources,
      (row) => row.name === urls(phase),
      `native resource ${phase}`,
    );
    const span = browserSpans.find((row) => row.url === urls(phase));
    const request = inbound(phase);
    if (phase === 'pre-load' || phase === 'post-load') {
      assert.ok(span, `browser fetch span ${phase}`);
      assert.equal(span.kind, 3, 'OTLP CLIENT kind');
      assert.equal(span.parentSpanId, null, `fetch span parent ${phase}`);
      assert.notEqual(
        span.traceId,
        document.traceId,
        `fetch vs document trace ${phase}`,
      );
      assert.notEqual(
        span.traceId,
        docWire.serverSpan.traceId,
        `fetch vs server document trace ${phase}`,
      );
      assert.equal(
        request.receivedTraceparent,
        header(span),
        `outbound traceparent ${phase}`,
      );
      assert.equal(
        request.serverSpan.traceId,
        span.traceId,
        `downstream trace ${phase}`,
      );
      assert.equal(
        request.serverSpan.parentSpanId,
        span.spanId,
        `downstream parent ${phase}`,
      );
      assert.deepEqual(
        link(timing),
        link(span),
        `resource timing matches fetch span ${phase}`,
      );
    } else {
      assert.equal(span, undefined, `browser request span ${phase}`);
      assert.equal(
        request.receivedTraceparent,
        null,
        `outbound traceparent ${phase}`,
      );
      assert.equal(
        request.serverSpan.parentSpanId,
        null,
        `server span parent ${phase}`,
      );
      assert.notEqual(
        request.serverSpan.traceId,
        document.traceId,
        `server vs browser document ${phase}`,
      );
      assert.notEqual(
        request.serverSpan.traceId,
        docWire.serverSpan.traceId,
        `server vs server document ${phase}`,
      );
      assert.deepEqual(
        link(timing),
        phase === 'pre-sdk' || phase === 'pending-first'
          ? link(document)
          : emptyLink,
        `resource timing fallback ${phase}`,
      );
    }
    if (phase.startsWith('pending-')) {
      assert(nativeEntry.fetchStart < start('sdk-started'));
      assert(nativeEntry.responseEnd > start('sdk-started'));
      if (phase === 'pending-first') {
        assert(nativeEntry.responseEnd < loadEventStart);
      } else {
        assert(nativeEntry.responseEnd >= loadEventEnd);
      }
    } else if (phase === 'pre-sdk' || phase === 'pre-load') {
      assert.ok(
        nativeEntry.responseEnd <= loadEventStart,
        `native resource completed before load ${phase}`,
      );
    } else {
      assert.ok(
        nativeEntry.fetchStart >= loadEventEnd,
        `native resource started after load ${phase}`,
      );
    }
    return {
      phase,
      timingLog: link(timing),
      browserSpan: span ? ids(span) : null,
      wireTraceparent: request.receivedTraceparent,
      serverSpan: request.serverSpan,
    };
  });

  assert.equal(
    new Set(browserSpans.map((row) => row.traceId)).size,
    3,
    'browser trace count',
  );
  assert.equal(
    new Set(received.spans.map((row) => row.traceId)).size,
    mode === 'known' ? 7 : 8,
    'total trace count',
  );

  return {
    counts: {
      browserSpans: browserSpans.length,
      serverSpans: serverSpans.length,
      navigationTiming: 1,
      resourceTiming: requests.length,
      consoleLogs: consoleLogs.length,
      duplicateSpans: 0,
      missingSpanParents: 0,
      missingReferencedSpans: 0,
    },
    document: {
      metaTraceparent: browser.metaTraceparent,
      serverSpan: docWire.serverSpan,
      browserSpan: ids(document),
      spanCreatedAtMs: documentStart.observedAt,
      loadEventStartMs: loadEventStart,
      spanStartTimeUnixNano: document.startTimeUnixNano,
      navigationLog: link(navigation),
    },
    requests,
    console: markers.map((body) => ({
      body,
      exported: consoleLogs.some((row) => row.body === body),
      ...emptyLink,
    })),
  };
}
