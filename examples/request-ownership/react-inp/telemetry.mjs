import { WebVitalsInstrumentation } from '@opentelemetry/browser-instrumentation/experimental/web-vitals';
import { startBrowserSdk } from '@opentelemetry/browser-sdk';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { BatchLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { InpBlameLogRecordProcessor } from 'react-inp-blame/otel';

const prefix = 'react_inp_blame.';
const safeFields = new Set([
  'status',
  'blame.kind',
  'blame.ms',
  'blame.confidence',
  'react_status',
  'react_build',
  'commits.count',
  'commits.rendered',
  'commits.ms',
  'follow_ups.count',
  'follow_ups.ms',
]);
const isInp = (record) => record.attributes['browser.web_vital.name'] === 'inp';

class InpPrivacyProcessor {
  onEmit(record) {
    if (!isInp(record)) {
      return;
    }
    for (const key of Object.keys(record.attributes)) {
      if (key.startsWith(prefix) && !safeFields.has(key.slice(prefix.length))) {
        delete record.attributes[key];
      }
    }
  }
  async forceFlush() {}
  async shutdown() {}
}

// Snapshot after the app processors. This proves the processors-only control
// still processes a genuine INP even though it has no HTTP exporter.
export const observedInp = [];
const observation = {
  onEmit(record) {
    if (isInp(record)) {
      observedInp.push({ ...record.attributes });
    }
  },
  async forceFlush() {},
  async shutdown() {},
};

function logConfig(mode, url, fault) {
  const exportConfig = { url };
  if (mode === 'processors-and-sdk-exporter') {
    return { processors: [new InpBlameLogRecordProcessor()], exportConfig };
  }
  if (mode === 'sdk-exporter') {
    return { exportConfig };
  }
  if (mode === 'processors-only') {
    return { processors: [new InpBlameLogRecordProcessor(), observation] };
  }
  if (mode === 'explicit-exporter') {
    const processors = [
      new InpBlameLogRecordProcessor(
        fault === 'privacy' ? { labels: () => true } : undefined,
      ),
    ];
    if (fault !== 'export') {
      processors.push(
        new BatchLogRecordProcessor({ exporter: new OTLPLogExporter({ url }) }),
      );
    }
    return { processors };
  }
  const controls = {
    'one-component': ['PrivateCounterCanary'],
    'throwing-filter': () => {
      throw new Error('denied');
    },
    'all-names': () => true,
    filtered: () => true,
  };
  const processors = [
    new InpBlameLogRecordProcessor({ labels: controls[mode] }),
  ];
  if (mode === 'filtered') {
    processors.push(new InpPrivacyProcessor());
  }
  return { processors, exportConfig };
}

export function startTelemetry(mode, fault) {
  const url = new URL(`/v1/logs?mode=${mode}`, location.origin).href;
  return startBrowserSdk({
    serviceName: 'browser-react-inp',
    instrumentations: [
      new WebVitalsInstrumentation({
        includeRawAttribution: false,
        includeAttribution: false,
      }),
    ],
    logs: logConfig(mode, url, fault),
  });
}
