import {
  context,
  createContextKey,
  ROOT_CONTEXT,
  trace,
} from '@opentelemetry/api';
import { FetchInstrumentation } from '@opentelemetry/browser-instrumentation/experimental/fetch';
import { startTracesSdk } from '@opentelemetry/browser-sdk/traces';

// Separate builds of this file share only the OTel global context and this key.
const owner = createContextKey('app.microfrontend.id');
export function install(id, globals, instrument) {
  const processor = {
    onStart(span, parent) {
      const value = parent.getValue(owner);
      if (value) {
        span.setAttribute('microfrontend.id', value);
      }
    },
    onEnd(span) {
      const url = span.attributes['url.full'];
      window.records.push({
        provider: id,
        name: span.name,
        owner: span.attributes['microfrontend.id'] ?? null,
        path: url ? new URL(url).pathname : null,
        trace: span.spanContext().traceId,
        span: span.spanContext().spanId,
        parent: span.parentSpanContext?.spanId ?? null,
      });
    },
    async forceFlush() {},
    async shutdown() {},
  };
  const sdk = startTracesSdk({
    serviceName: id,
    setGlobals: globals,
    processors: [processor],
  });
  const network = instrument ? new FetchInstrumentation() : null;
  network?.enable({
    tracerProvider: sdk.tracerProvider,
    propagator: sdk.propagator,
  });
  const tracer = sdk.tracerProvider.getTracer(id);
  return {
    mount() {
      const parent = ROOT_CONTEXT.setValue(owner, id);
      const mount = tracer.startSpan(`mount ${id}`, {}, parent);
      const button = document.createElement('button');
      button.textContent = id;
      document.body.append(button);
      mount.end();
      this.unmount = () => {
        button.remove();
        network?.disable();
      };
      return () => {
        const action = tracer.startSpan(`action ${id}`, {}, parent);
        const captured = trace.setSpan(parent, action);
        const send = (phase) =>
          fetch(`/api/${id}/${phase}`).then((r) => r.text());
        return context.with(captured, () => {
          const immediate = send('sync');
          let release;
          const gate = new Promise((resolve) => {
            release = resolve;
          });
          const resume = async () => {
            if (
              window.mode === 'shell-await' ||
              window.mode === 'shell-reenter'
            ) {
              await Promise.resolve();
            }
            const request = () => send('delayed');
            return window.mode === 'shell-reenter'
              ? context.with(captured, request)
              : request();
          };
          const delayed = gate.then(
            window.bindOwner ? context.bind(captured, resume) : resume,
          );
          return {
            release,
            done: Promise.all([immediate, delayed]).finally(() => action.end()),
          };
        });
      };
    },
    shutdown: () => sdk.shutdown(),
  };
}
