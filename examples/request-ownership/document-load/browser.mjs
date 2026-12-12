import { ConsoleInstrumentation } from '@opentelemetry/browser-instrumentation/experimental/console';
import { DocumentLoadInstrumentation } from '@opentelemetry/browser-instrumentation/experimental/document-load';
import { FetchInstrumentation } from '@opentelemetry/browser-instrumentation/experimental/fetch';
import { NavigationTimingInstrumentation } from '@opentelemetry/browser-instrumentation/experimental/navigation-timing';
import { ResourceTimingInstrumentation } from '@opentelemetry/browser-instrumentation/experimental/resource-timing';
import { startBrowserSdk } from '@opentelemetry/browser-sdk';
import {
  InMemoryLogRecordExporter,
  SimpleLogRecordProcessor,
} from '@opentelemetry/sdk-logs';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace';

export function start(stages) {
  const spans = new InMemorySpanExporter();
  const logs = new InMemoryLogRecordExporter();
  const spanStarts = [];
  const spanProbe = new SimpleSpanProcessor({ exporter: spans });
  spanProbe.onStart = (span) =>
    spanStarts.push({
      name: span.name,
      traceId: span.spanContext().traceId,
      spanId: span.spanContext().spanId,
      observedAt: performance.now(),
      readyState: document.readyState,
    });
  const sdk = startBrowserSdk({
    serviceName: 'fixture-browser',
    logLevel: 'ERROR',
    traces: {
      exportConfig: { url: `${location.origin}/v1/traces` },
      processors: [spanProbe],
    },
    logs: {
      exportConfig: { url: `${location.origin}/v1/logs` },
      processors: [new SimpleLogRecordProcessor({ exporter: logs })],
    },
    instrumentations: [
      new DocumentLoadInstrumentation(),
      new NavigationTimingInstrumentation(),
      new FetchInstrumentation({ ignoreUrls: [/\/v1\/(traces|logs)$/] }),
      new ResourceTimingInstrumentation({
        ignoreUrls: [/\/(browser\.js|load-gate)$/, /\/v1\/(traces|logs)$/],
      }),
      new ConsoleInstrumentation(),
    ],
  });
  if (sdk.invalidConfig) {
    throw new Error('Browser SDK did not start');
  }
  return {
    snapshot: () => ({
      stages,
      spanStarts,
      timeOrigin: performance.timeOrigin,
      metaTraceparent:
        document.querySelector('meta[name=traceparent]')?.content ?? null,
      navigation: performance
        .getEntriesByType('navigation')
        .map((entry) => entry.toJSON()),
      resources: performance
        .getEntriesByType('resource')
        .map((entry) => entry.toJSON()),
      spans: spans.getFinishedSpans().map((span) => ({
        scope: span.instrumentationScope.name,
        name: span.name,
        kind: span.kind,
        url: span.attributes['url.full'],
        traceId: span.spanContext().traceId,
        spanId: span.spanContext().spanId,
        parentSpanId: span.parentSpanContext?.spanId ?? null,
      })),
      logs: logs.getFinishedLogRecords().map((log) => ({
        scope: log.instrumentationScope.name,
        eventName: log.eventName,
        url: log.attributes['url.full'] ?? null,
        body: log.body ?? null,
        traceId: log.spanContext?.traceId ?? null,
        spanId: log.spanContext?.spanId ?? null,
      })),
    }),
    shutdown: () => sdk.shutdown(),
  };
}
