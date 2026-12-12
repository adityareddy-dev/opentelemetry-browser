import {
  context,
  createTraceState,
  propagation,
  ROOT_CONTEXT,
  trace,
} from '@opentelemetry/api';
import { FetchInstrumentation } from '@opentelemetry/browser-instrumentation/experimental/fetch';
import { XhrInstrumentation } from '@opentelemetry/browser-instrumentation/experimental/xhr';
import { startTracesSdk } from '@opentelemetry/browser-sdk/traces';
import {
  CompositePropagator,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from '@opentelemetry/core';
import { B3Propagator } from '@opentelemetry/propagator-b3';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace';

const w3c = new W3CTraceContextPropagator();
const b3 = new B3Propagator();
const baggage = new W3CBaggagePropagator();
const composite = new CompositePropagator({ propagators: [w3c, b3, baggage] });
const b3Fields = [
  'b3',
  'x-b3-traceid',
  'x-b3-spanid',
  'x-b3-parentspanid',
  'x-b3-sampled',
  'x-b3-flags',
];

function senderWithKnownCallerHeaders(policy, callerHeaders) {
  if (policy === 'configured composite') {
    return composite;
  }

  const names = new Headers(callerHeaders);
  const callerW3c = w3c.fields().some((name) => names.has(name));
  const callerB3 = b3Fields.some((name) => names.has(name));
  const skipBoth = policy === 'grouped presence' && (callerW3c || callerB3);
  return {
    fields: () => composite.fields(),
    extract: (...args) => composite.extract(...args),
    inject(ctx, carrier, setter) {
      if (!skipBoth && !callerW3c) {
        w3c.inject(ctx, carrier, setter);
      }
      if (!skipBoth && !callerB3) {
        b3.inject(ctx, carrier, setter);
      }
      baggage.inject(ctx, carrier, {
        set: (headers, name, value) => headers.append(name, value),
      });
    },
  };
}

function sendXhr(url, headers) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', url);
    for (const [name, value] of Object.entries(headers)) {
      xhr.setRequestHeader(name, value);
    }
    xhr.timeout = 5000;
    xhr.onload = () => resolve(xhr.status);
    xhr.onerror = () => reject(new Error('XHR network error'));
    xhr.ontimeout = () => reject(new Error('XHR timeout'));
    xhr.send();
  });
}

window.replay = async (cases, automaticRoot) => {
  const sdk = startTracesSdk({
    processors: [
      new SimpleSpanProcessor({ exporter: new InMemorySpanExporter() }),
    ],
  });
  const spanContext = {
    ...automaticRoot,
    traceFlags: 1,
    traceState: createTraceState('fixture=automatic'),
  };
  const active = propagation.setBaggage(
    trace.setSpanContext(ROOT_CONTEXT, spanContext),
    propagation.createBaggage({ automatic: { value: 'two' } }),
  );

  try {
    const clientSpans = [];
    for (const { id, policy, transport, headers } of cases) {
      const spans = [];
      const options = { requestHook: (span) => spans.push(span.spanContext()) };
      const fetchCase = transport === 'Fetch';
      const instrument = fetchCase
        ? new FetchInstrumentation(options)
        : new XhrInstrumentation(options);
      instrument.enable({
        tracerProvider: sdk.tracerProvider,
        propagator: senderWithKnownCallerHeaders(policy, headers),
      });
      try {
        const url = `/echo/${id}`;
        const status = await context.with(active, () =>
          fetchCase
            ? fetch(url, { headers, signal: AbortSignal.timeout(5000) }).then(
                (response) => response.status,
              )
            : sendXhr(url, headers),
        );
        if (status !== 200) {
          throw new Error(`${transport} ${url} returned ${status}`);
        }
        clientSpans.push(spans);
      } finally {
        instrument.disable();
      }
    }
    return clientSpans;
  } finally {
    await sdk.shutdown();
  }
};
