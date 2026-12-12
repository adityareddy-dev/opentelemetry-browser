import { once } from 'node:events';
import { createServer } from 'node:http';
import {
  defaultTextMapGetter,
  defaultTextMapSetter,
  ROOT_CONTEXT,
  SpanKind,
  trace,
} from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';

export const requestPhases = [
  'pre-sdk',
  'pending-first',
  'pending-late',
  'pre-load',
  'post-load',
  'post-load-image',
];

const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>';

function html(mode, metaTraceparent) {
  const meta = metaTraceparent
    ? `<meta name="traceparent" content="${metaTraceparent}">`
    : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">${meta}
<title>Document trace correlation</title><link rel="icon" href="data:,">
<script>
  const base = '/case/${mode}';
  const fixture = window.fixture = { stages: {} };
  function mark(name) {
    fixture.stages[name] = { time: performance.now(), readyState: document.readyState };
  }
  async function request(phase) {
    mark(phase);
    const response = await fetch(base + '/' + phase);
    if (!response.ok) throw new Error(phase + ': ' + response.status);
    await response.text();
    mark(phase + '-done');
  }
  (async () => {
    console.log('fixture:pre-sdk');
    const pendingFirst = request('pending-first');
    const pendingLate = request('pending-late');
    await request('pre-sdk');
    const { start } = await import('/browser.js');
    Object.assign(fixture, start(fixture.stages));
    mark('sdk-started');
    console.log('fixture:pre-load');
    await Promise.all([request('pre-load'), pendingFirst]);
    mark('before-release');
    fixture.late = async () => {
      console.log('fixture:post-load');
      await Promise.all([request('post-load'), pendingLate]);
      mark('post-load-image');
      const image = new Image();
      image.src = base + '/post-load-image';
      await image.decode();
      mark('post-load-image-done');
    };
  })().catch((error) => { fixture.error = String(error); });
</script></head>
<body><h1>Document trace correlation</h1>
<img alt="" src="/case/${mode}/load-gate">
</body></html>`;
}

function send(response, contentType, body) {
  response.writeHead(200, {
    'content-type': contentType,
    'cache-control': 'no-store',
  });
  response.end(body);
}

export async function serve(bundle) {
  const wire = [];
  const otlp = [];
  const errors = [];
  const gates = new Map();
  const pending = new Map();
  for (const mode of ['known', 'absent']) {
    for (const phase of ['pending-first', 'pending-late']) {
      pending.set(mode + phase, Promise.withResolvers());
    }
  }
  const propagator = new W3CTraceContextPropagator();
  let provider;
  let origin;
  const server = createServer(async (request, response) => {
    try {
      const { pathname } = new URL(request.url, origin);

      if (
        request.method === 'POST' &&
        ['/v1/logs', '/v1/traces'].includes(pathname)
      ) {
        const chunks = [];
        for await (const chunk of request) {
          chunks.push(chunk);
        }
        const payload = JSON.parse(Buffer.concat(chunks).toString());
        otlp.push({
          endpoint: pathname,
          contentType: request.headers['content-type'],
          payload,
        });
        send(response, 'application/json', '{}');
        return;
      }

      if (pathname === '/browser.js') {
        send(response, 'application/javascript', bundle);
        return;
      }

      const [, mode, phase] =
        /^\/case\/(known|absent)(?:\/([a-z-]+))?$/.exec(pathname) ?? [];
      if (
        !mode ||
        (phase && phase !== 'load-gate' && !requestPhases.includes(phase))
      ) {
        response.writeHead(404).end();
        return;
      }
      if (phase === 'load-gate') {
        gates.set(mode, response);
        return;
      }

      const parent = propagator.extract(
        ROOT_CONTEXT,
        request.headers,
        defaultTextMapGetter,
      );
      const span = provider.getTracer('fixture-server').startSpan(
        phase ?? 'document response',
        {
          kind: SpanKind.SERVER,
          attributes: { 'url.full': origin + pathname },
        },
        parent,
      );
      const carrier = {};
      propagator.inject(
        trace.setSpan(ROOT_CONTEXT, span),
        carrier,
        defaultTextMapSetter,
      );
      const metaTraceparent =
        !phase && mode === 'known' ? carrier.traceparent : null;
      wire.push({
        path: pathname,
        receivedTraceparent: request.headers.traceparent ?? null,
        htmlMetaTraceparent: metaTraceparent,
        serverSpan: {
          traceId: span.spanContext().traceId,
          spanId: span.spanContext().spanId,
          parentSpanId: trace.getSpanContext(parent)?.spanId ?? null,
        },
      });
      if (phase === 'pending-first' || phase === 'pending-late') {
        await pending.get(mode + phase).promise;
      }
      if (phase === 'pre-load' || phase === 'post-load') {
        const key =
          mode + (phase === 'pre-load' ? 'pending-first' : 'pending-late');
        pending.get(key).resolve();
      }
      if (!phase) {
        send(response, 'text/html; charset=utf-8', html(mode, metaTraceparent));
      } else if (phase === 'post-load-image') {
        send(response, 'image/svg+xml', svg);
      } else {
        send(response, 'text/plain', phase);
      }
      span.end();
    } catch (error) {
      errors.push(String(error));
      response.writeHead(500).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
  provider = new TracerProvider({
    resource: resourceFromAttributes({ 'service.name': 'fixture-server' }),
    spanProcessors: [
      new SimpleSpanProcessor({
        exporter: new OTLPTraceExporter({ url: `${origin}/v1/traces` }),
      }),
    ],
  });
  return {
    origin,
    wire,
    otlp,
    errors,
    hasGate: (mode) => gates.has(mode),
    releaseGate(mode) {
      send(gates.get(mode), 'image/svg+xml', svg);
      gates.delete(mode);
    },
    flush: () => provider.forceFlush(),
    async close() {
      try {
        await provider.shutdown();
      } finally {
        for (const gate of gates.values()) {
          gate.destroy();
        }
        const closed = once(server, 'close');
        server.close();
        server.closeAllConnections();
        await closed;
      }
    },
  };
}
