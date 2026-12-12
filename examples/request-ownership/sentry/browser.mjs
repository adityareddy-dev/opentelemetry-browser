import { context, propagation, ROOT_CONTEXT } from '@opentelemetry/api';
import { FetchInstrumentation } from '@opentelemetry/browser-instrumentation/experimental/fetch';
import { XhrInstrumentation } from '@opentelemetry/browser-instrumentation/experimental/xhr';
import { startBrowserSdk } from '@opentelemetry/browser-sdk';
import {
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from '@opentelemetry/core';
import * as Sentry from '@sentry/browser';

const otelBaggageKey = 'fixture-otel';
const traceHeaders = ['traceparent', 'tracestate', 'sentry-trace', 'baggage'];

// Record successful writes from every wrapper before native send.
function trackXhrHeaders() {
  const sent = new WeakMap();
  const { open, setRequestHeader } = XMLHttpRequest.prototype;
  XMLHttpRequest.prototype.open = function (...args) {
    sent.set(this, new Headers());
    return open.apply(this, args);
  };
  XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
    const result = setRequestHeader.call(this, name, value);
    sent.get(this)?.append(name, value);
    return result;
  };
  return sent;
}

// Adapt the SDK-supplied default composite at the normal injection point.
// XHR's own carrier starts empty, so use the live request's recorded writes.
function modelPolicy(instrumentation, policy, beforeInject, xhrHeaders) {
  let currentXhr;
  if (xhrHeaders) {
    const addHeaders = instrumentation._addHeaders;
    instrumentation._addHeaders = function (xhr, ...args) {
      currentXhr = xhr;
      try {
        return addHeaders.call(this, xhr, ...args);
      } finally {
        currentXhr = undefined;
      }
    };
  }
  const enable = instrumentation.enable.bind(instrumentation);
  const trace = new W3CTraceContextPropagator();
  const baggage = new W3CBaggagePropagator();
  instrumentation.enable = ({ propagator, ...deps }) => {
    enable({
      ...deps,
      propagator: {
        fields: () => propagator.fields(),
        extract: (...args) => propagator.extract(...args),
        inject(ctx, carrier, setter) {
          const existing = xhrHeaders ? xhrHeaders.get(currentXhr) : carrier;
          if (!existing) {
            throw new Error('Missing XHR request header state');
          }
          const fields = propagator.fields();
          const hasField = (names) => names.some((name) => existing.has(name));
          const skipComposite = policy === 'skip-composite' && hasField(fields);
          const skipTrace =
            policy === 'append-baggage' && hasField(trace.fields());
          beforeInject.push({
            fields,
            carrier: Object.fromEntries(carrier.entries()),
            existing: Object.fromEntries(
              traceHeaders
                .filter((name) => existing.has(name))
                .map((name) => [name, existing.get(name)]),
            ),
            skipComposite,
            skipTrace,
          });
          if (policy === 'skip-composite') {
            if (!skipComposite) {
              propagator.inject(ctx, carrier, setter);
            }
            return;
          }
          if (!skipTrace) {
            trace.inject(ctx, carrier, setter);
          }
          baggage.inject(ctx, carrier, {
            set: (h, key, value) => h.append(key, value),
          });
        },
      },
    });
  };
}

function xhrGet(path) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', path);
    xhr.onload = () =>
      xhr.status === 200
        ? resolve(xhr.responseText)
        : reject(new Error(`XHR ${xhr.status}`));
    xhr.onerror = () => reject(new Error('XHR network error'));
    xhr.send();
  });
}

globalThis.runFixture = async ({
  order,
  policy,
  optIn,
  runId,
  transports,
  baggageInputs,
}) => {
  const otelSpans = [];
  const sentrySpans = [];
  const beforeInject = [];
  const envelopes = [];
  const pageRows = [];
  const xhrHeaders = policy === 'released' ? undefined : trackXhrHeaders();
  let sdk;
  let sentry;
  let resolvedTraceparent;
  let initialFunctions = {
    fetch: globalThis.fetch,
    xhrSend: XMLHttpRequest.prototype.send,
  };
  const setup = [];
  for (const name of order) {
    if (name === 'otel') {
      const fetchInstrumentation = new FetchInstrumentation();
      const xhrInstrumentation = new XhrInstrumentation();
      if (policy !== 'released') {
        modelPolicy(fetchInstrumentation, policy, beforeInject);
        modelPolicy(xhrInstrumentation, policy, beforeInject, xhrHeaders);
      }
      sdk = startBrowserSdk({
        logLevel: 'ERROR',
        instrumentations: [fetchInstrumentation, xhrInstrumentation],
        traces: {
          processors: [
            {
              onStart() {},
              onEnd(span) {
                otelSpans.push({
                  ctx: span.spanContext(),
                  url: span.attributes['url.full'],
                  name: span.name,
                });
              },
              forceFlush: async () => {},
              shutdown: async () => {},
            },
          ],
        },
      });
      if (
        !fetchInstrumentation.isEnabled() ||
        !xhrInstrumentation.isEnabled()
      ) {
        throw new Error('OTel instrumentation did not enable');
      }
    } else {
      sentry = Sentry.init({
        dsn: `${location.protocol}//fixturepublickey@${location.host}/1`,
        defaultIntegrations: false,
        tracesSampleRate: 1,
        release: 'example-loopback',
        sendClientReports: false,
        transport: () => ({
          send: async (envelope) => {
            envelopes.push(envelope[1].map(([item]) => item.type));
            return { statusCode: 200 };
          },
          flush: async () => true,
        }),
        ...(optIn ? { propagateTraceparent: true } : {}),
        integrations: [
          Sentry.browserTracingIntegration({
            instrumentPageLoad: false,
            instrumentNavigation: false,
            enableHTTPTimings: false,
            onRequestSpanStart(span) {
              const { traceId, spanId } = span.spanContext();
              sentrySpans.push({ traceId, spanId });
            },
          }),
        ],
      });
      resolvedTraceparent = sentry.getOptions().propagateTraceparent ?? null;
    }
    setup.push({
      name,
      wrappedFetch: globalThis.fetch !== initialFunctions.fetch,
      wrappedXhrSend:
        XMLHttpRequest.prototype.send !== initialFunctions.xhrSend,
    });
    initialFunctions = {
      fetch: globalThis.fetch,
      xhrSend: XMLHttpRequest.prototype.send,
    };
  }

  try {
    for (const transport of transports) {
      for (const withBaggage of baggageInputs) {
        const path = `/echo/${runId}/${transport}/${withBaggage ? 'otel-baggage' : 'empty'}`;
        const send = async () => {
          if (transport === 'xhr') {
            return xhrGet(path);
          }
          const response =
            transport === 'fetch-request'
              ? await fetch(new Request(path))
              : await fetch(path, { headers: new Headers() });
          if (!response.ok) {
            throw new Error(`Fetch ${response.status}`);
          }
          return response.text();
        };
        const ctx = withBaggage
          ? propagation.setBaggage(
              ROOT_CONTEXT,
              propagation.createBaggage({
                [otelBaggageKey]: { value: 'local' },
              }),
            )
          : ROOT_CONTEXT;
        const sendWithOtel = () => context.with(ctx, send);
        const sentryCount = sentrySpans.length;
        const injectCount = beforeInject.length;
        const body = await (sentry
          ? Sentry.startSpan(
              { name: `fixture ${path}`, op: 'fixture' },
              sendWithOtel,
            )
          : sendWithOtel());
        if (body !== path) {
          throw new Error(`Echo returned ${body} for ${path}`);
        }
        if (sdk) {
          // Fetch ends its span after reading its own clone of the response.
          for (
            let tick = 0;
            tick < 500 &&
            !otelSpans.some((span) => span.url === location.origin + path);
            tick++
          ) {
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        }
        pageRows.push({
          path,
          otel: otelSpans.filter((span) => span.url === location.origin + path),
          sentry: sentrySpans.slice(sentryCount),
          beforeInject: beforeInject.slice(injectCount),
        });
      }
    }
    await sentry?.flush(2000);
    return {
      setup,
      resolvedTraceparent,
      envelopes,
      pageRows,
      userAgent: navigator.userAgent,
    };
  } finally {
    await sdk?.shutdown();
    await sentry?.close(2000);
  }
};
