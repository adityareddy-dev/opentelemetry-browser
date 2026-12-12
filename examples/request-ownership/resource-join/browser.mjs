import { context, createContextKey, logs, trace } from '@opentelemetry/api';
import { FetchInstrumentation } from '@opentelemetry/browser-instrumentation/experimental/fetch';
import { ResourceTimingInstrumentation } from '@opentelemetry/browser-instrumentation/experimental/resource-timing';
import { startBrowserSdk } from '@opentelemetry/browser-sdk';

const key = createContextKey('example.visit');
const hard = performance.getEntriesByType('navigation')[0].navigationId;
const observed = [];
let active = 'A1';
let release;
let logCount = 0;
let spanCount = 0;
const current = () => observed.at(-1)?.id ?? hard;
const withOwner = location.search === '?owner';

const sdk = startBrowserSdk({
  serviceName: 'visit-join',
  traces: {
    processors: [
      {
        onStart(span, parent) {
          const id = current();
          if (id) span.setAttribute('example.at_start', id);
          const owner = parent.getValue(key);
          if (owner) {
            span.setAttribute('example.visit', owner);
          }
        },
        onEnd() {
          spanCount++;
        },
        async forceFlush() {},
        async shutdown() {},
      },
    ],
    exportConfig: { url: `${location.origin}/v1/traces` },
  },
  logs: {
    processors: [
      {
        onEmit(log, ctx) {
          if (log.eventName === 'browser.resource_timing') {
            logCount++;
          }
          const id = current();
          if (id) log.setAttribute('example.at_emit', id);
          const owner = ctx?.getValue(key);
          if (owner) {
            log.setAttribute('example.visit', owner);
          }
        },
        async forceFlush() {},
        async shutdown() {},
      },
    ],
    exportConfig: { url: `${location.origin}/v1/logs` },
  },
  instrumentations: [
    new FetchInstrumentation({
      requestHook() {
        logs.getLogger('visit-join').emit({ eventName: 'example.request' });
      },
      ignoreUrls: [/\/v1\//],
    }),
    new ResourceTimingInstrumentation({
      initiatorTypes: ['fetch'],
      ignoreUrls: [/\/v1\//],
    }),
  ],
});
const root = trace.getTracer('visit-join').startSpan('session');
const shared = trace.setSpan(context.active(), root);
const visit = (name) => (withOwner ? shared.setValue(key, name) : shared);
const observer = new PerformanceObserver((list) => {
  for (const e of list.getEntries()) {
    observed.push({
      id: e.navigationId,
      start: e.startTime,
      interaction: e.interactionId,
      delivered: performance.now(),
    });
  }
});
const soft =
  PerformanceObserver.supportedEntryTypes.includes('soft-navigation');
if (soft) observer.observe({ type: 'soft-navigation', buffered: true });
const request = (kind) =>
  fetch('/data', { method: 'POST', body: kind }).then((response) =>
    response.text(),
  );
window.arm = () => {
  const captured = visit(active);
  const { promise, resolve } = Promise.withResolvers();
  release = resolve;
  promise.then(context.bind(captured, () => request('callback')));
};
document.querySelector('button').onclick = () => {
  const next = active === 'A1' ? 'B1' : 'A2';
  context.with(visit(next), () => request('route'));
  release();
  history.pushState(null, '', next === 'B1' ? '/b' : '/a');
  document.querySelector('h1').textContent =
    next === 'B1' ? 'B: payment and shipping' : 'A: product catalogue';
  active = next;
};
window.snapshot = () => ({
  soft,
  hard,
  observed,
  logCount,
  spanCount,
  resources: performance
    .getEntriesByName(`${location.origin}/data`)
    .map((e) => ({
      start: e.startTime,
      end: e.responseEnd,
      bytes: e.decodedBodySize,
      id: e.navigationId,
      interaction: e.interactionId ?? null,
    })),
});
window.finish = () => {
  root.end();
  return sdk.shutdown();
};
