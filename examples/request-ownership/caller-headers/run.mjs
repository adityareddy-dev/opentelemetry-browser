import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { propagation, ROOT_CONTEXT, trace } from '@opentelemetry/api';
import {
  CompositePropagator,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from '@opentelemetry/core';
import { B3Propagator } from '@opentelemetry/propagator-b3';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const caller = { traceId: '1'.repeat(32), spanId: '1'.repeat(16) };
const automaticRoot = { traceId: '2'.repeat(32), spanId: '2'.repeat(16) };
const callerB3 = {
  'x-b3-traceid': caller.traceId,
  'x-b3-spanid': caller.spanId,
  'x-b3-sampled': '1',
};
const callerBaggage = 'caller=one';
const automaticBaggage = 'automatic=two';
const withCallerBaggage = { baggage: callerBaggage };
const caseB3 = ['caller B3 + baggage', { ...callerB3, ...withCallerBaggage }];
const caseTraceState = ['lone tracestate', { tracestate: 'fixture=caller' }];
const caseB3Id = ['lone x-b3-traceid', { 'x-b3-traceid': caller.traceId }];
const cases = ['Fetch', 'XHR']
  .flatMap((transport) =>
    [
      ['per child', ...caseB3, ['w3c'], ['caller B3', 'automatic W3C']],
      ['grouped presence', ...caseB3, [], ['caller B3', 'caller B3']],
      [
        'grouped presence',
        'baggage only',
        withCallerBaggage,
        ['w3c', 'b3'],
        ['automatic', 'automatic'],
      ],
      [
        'configured composite',
        ...caseTraceState,
        ['w3c', 'b3'],
        ['automatic', 'automatic'],
      ],
      ['grouped presence', ...caseTraceState, [], ['none', 'none']],
      [
        'configured composite',
        ...caseB3Id,
        ['w3c', 'b3'],
        ['automatic', 'automatic'],
      ],
      ['grouped presence', ...caseB3Id, [], ['none', 'none']],
    ].map(([policy, input, headers, injected, winners]) => ({
      transport,
      policy,
      input,
      headers,
      injected,
      winners,
    })),
  )
  .map((entry, id) => ({ id, ...entry }));

const w3c = new W3CTraceContextPropagator();
const b3 = new B3Propagator();
const bag = new W3CBaggagePropagator();
const getter = { get: (headers, name) => headers[name], keys: Object.keys };
const receiverOrders = {
  'W3C then B3': new CompositePropagator({ propagators: [w3c, b3, bag] }),
  'B3 then W3C': new CompositePropagator({ propagators: [b3, w3c, bag] }),
};

function verify(entry, wire, spans) {
  const { transport, policy, input, headers, injected, winners } = entry;
  const label = `${transport} / ${policy} / ${input}`;
  assert.equal(spans.length, 1, `${label}: client span count`);
  const [{ traceId, spanId }] = spans;
  assert.equal(traceId, automaticRoot.traceId, label);
  assert.match(spanId, /^[a-f0-9]{16}$/, label);
  assert.notEqual(spanId, automaticRoot.spanId, label);

  const expectedWire = { ...headers };
  if (injected.includes('w3c')) {
    expectedWire.traceparent = `00-${traceId}-${spanId}-01`;
    expectedWire.tracestate =
      transport === 'XHR' && headers.tracestate
        ? 'fixture=caller, fixture=automatic'
        : 'fixture=automatic';
  }
  if (injected.includes('b3')) {
    expectedWire.b3 = `${traceId}-${spanId}-1`;
  }
  expectedWire.baggage = headers.baggage
    ? `${callerBaggage}, ${automaticBaggage}`
    : automaticBaggage;
  assert.deepEqual(wire, expectedWire, `${label}: received headers`);

  const results = Object.entries(receiverOrders).map(([order, extractor]) => {
    const ctx = extractor.extract(ROOT_CONTEXT, wire, getter);
    const parent = trace.getSpanContext(ctx);
    let winner = 'none';
    if (parent) {
      assert.equal(parent.isRemote, true, label);
      if (
        parent.traceId === caller.traceId &&
        parent.spanId === caller.spanId
      ) {
        winner = 'caller B3';
      } else {
        assert.deepEqual(
          [parent.traceId, parent.spanId],
          [traceId, spanId],
          label,
        );
        winner = wire.b3 ? 'automatic' : 'automatic W3C';
      }
    }

    const baggage = Object.fromEntries(
      (propagation.getBaggage(ctx)?.getAllEntries() ?? []).map(
        ([key, { value }]) => [key, value],
      ),
    );
    assert.deepEqual(
      baggage,
      headers.baggage
        ? { caller: 'one', automatic: 'two' }
        : { automatic: 'two' },
      `${label}: baggage after ${order}`,
    );
    return [order, winner];
  });
  assert.deepEqual(
    results.map(([, winner]) => winner),
    winners,
    `${label}: extracted parents`,
  );
  return {
    transport,
    policy,
    input,
    ...Object.fromEntries(results),
    baggage: wire.baggage,
  };
}

const {
  outputFiles: [bundle],
} = await build({
  entryPoints: [fileURLToPath(new URL('browser.mjs', import.meta.url))],
  bundle: true,
  platform: 'browser',
  write: false,
});
const requests = new Map();
const server = createServer((request, response) => {
  if (request.url === '/') {
    return response
      .writeHead(200, { 'Content-Type': 'text/html' })
      .end('<!doctype html><script src="/browser.js"></script>');
  }
  if (request.url === '/browser.js') {
    return response
      .writeHead(200, { 'Content-Type': 'text/javascript' })
      .end(bundle.contents);
  }
  if (
    request.method === 'GET' &&
    /^\/echo\/\d+$/.test(request.url) &&
    !requests.has(request.url)
  ) {
    const headers = Object.entries(request.headers).filter(([name]) =>
      /^(traceparent|tracestate|baggage|b3|x-b3-.+)$/.test(name),
    );
    requests.set(request.url, Object.fromEntries(headers));
    return response.writeHead(200, { 'Cache-Control': 'no-store' }).end('ok');
  }
  return response.writeHead(404).end();
});

const scratch = await mkdtemp(
  fileURLToPath(new URL('.chrome-', import.meta.url)),
);
process.env.TMPDIR = process.env.TMP = process.env.TEMP = scratch;
let chrome;
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const chromeOptions = process.env.CHROME_BIN
    ? { executablePath: process.env.CHROME_BIN }
    : { channel: 'chrome' };
  chrome = await chromium.launch({ ...chromeOptions, headless: true });
  const page = await chrome.newPage({ serviceWorkers: 'block' });
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === origin
      ? route.continue()
      : route.abort(),
  );
  await page.goto(origin);
  const clientSpans = await page.evaluate(
    ({ cases, automaticRoot }) => window.replay(cases, automaticRoot),
    { cases, automaticRoot },
  );
  assert.equal(requests.size, cases.length);
  const results = cases.map((entry) =>
    verify(entry, requests.get(`/echo/${entry.id}`), clientSpans[entry.id]),
  );
  console.table(results);
  console.log(
    `PASS: ${results.length} same-origin GETs in Chrome ${chrome.version()}`,
  );
} finally {
  try {
    await chrome?.close();
  } finally {
    server.closeAllConnections();
    if (server.listening) {
      await new Promise((resolve) => server.close(resolve));
    }
    await rm(scratch, { recursive: true, force: true });
  }
}
