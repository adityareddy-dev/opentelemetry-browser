import { context, createContextKey } from '@opentelemetry/api';
import { FetchInstrumentation } from '@opentelemetry/browser-instrumentation/experimental/fetch';
import { startBrowserSdk } from '@opentelemetry/browser-sdk';

const key = createContextKey('example.visit');
const hard = performance.getEntriesByType('navigation')[0].navigationId;
const bind = location.search === '?bind';
let id = hard;
let active = 'A1';
const observed = [];
const actions = [];
const spans = [];

const processor = {
  onStart(span, parent) {
    span.setAttribute('example.start', performance.now());
    span.setAttribute('example.observed', id);
    const visit = parent.getValue(key);
    if (visit) {
      span.setAttribute('example.visit', visit);
    }
  },
  onEnd(span) {
    const a = span.attributes;
    spans.push({
      path: new URL(a['url.full']).pathname,
      start: a['example.start'],
      id: a['example.observed'],
      visit: a['example.visit'] ?? null,
      status: a['http.response.status_code'],
    });
  },
  async forceFlush() {},
  async shutdown() {},
};
startBrowserSdk({
  serviceName: 'visit-test',
  traces: { processors: [processor] },
  instrumentations: [new FetchInstrumentation()],
});
const observer = new PerformanceObserver((list) => {
  for (const entry of list.getEntries()) {
    id = entry.navigationId;
    observed.push({
      id,
      start: entry.startTime,
      paint: entry.paintTime,
      delivered: performance.now(),
      interaction: entry.interactionId,
    });
  }
});
observer.observe({ type: 'soft-navigation', buffered: true });

const frame = () =>
  new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(resolve)),
  );
const visit = (name) =>
  bind ? context.active().setValue(key, name) : context.active();
let release;
window.arm = () => {
  const captured = visit(active);
  const { promise, resolve } = Promise.withResolvers();
  release = resolve;
  promise.then(
    context.bind(captured, () => fetch(`/data/callback/${actions.length}`)),
  );
};

document.querySelector('button').onclick = async (event) => {
  const first = active === 'A1';
  const next = first ? 'B1' : 'A2';
  const action = { input: event.timeStamp, next };
  actions.push(action);
  context.with(visit(next), () => fetch(`/data/route/${actions.length}`));
  release();
  const change = () => {
    history.pushState(null, '', first ? '/b' : '/a');
    action.url = performance.now();
  };
  if (first) {
    change();
  }
  await new Promise((resolve) => setTimeout(resolve, 35));
  document.querySelector('h1').textContent = first
    ? 'B: payment and shipping'
    : 'A: product catalogue';
  await frame();
  if (!first) {
    change();
  }
  active = next;
};

window.read = () => ({
  hard,
  active,
  observed,
  actions,
  spans,
  entries: performance
    .getEntriesByType('resource')
    .filter((e) => e.initiatorType === 'fetch')
    .map((e) => ({
      path: new URL(e.name).pathname,
      start: e.startTime,
      end: e.responseEnd,
      id: e.navigationId,
      interaction: e.interactionId ?? null,
    })),
});
