import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  defaultTextMapGetter,
  propagation,
  ROOT_CONTEXT,
  trace,
} from '@opentelemetry/api';
import {
  CompositePropagator,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from '@opentelemetry/core';
import { propagationContextFromHeaders } from '@sentry/core';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

import { verify } from './verify.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const chrome = process.env.CHROME_BIN;
const transports = ['fetch-init', 'fetch-request', 'xhr'];
const policies = ['released', 'skip-composite', 'append-baggage'];
const sentryFirst = ['sentry', 'otel'];
const otelFirst = ['otel', 'sentry'];
const scenarios = [
  { id: 'sentry-only', order: ['sentry'], policy: 'released' },
  { id: 'otel-only', order: ['otel'], policy: 'released' },
  ...policies.flatMap((policy) => [
    { id: `sentry-first-${policy}`, order: sentryFirst, policy },
    { id: `otel-first-${policy}`, order: otelFirst, policy },
  ]),
  {
    id: 'sentry-only-opt-in',
    order: ['sentry'],
    policy: 'released',
    optIn: true,
  },
  ...policies.flatMap((policy) => [
    {
      id: `sentry-first-opt-in-${policy}`,
      order: sentryFirst,
      policy,
      optIn: true,
    },
    {
      id: `otel-first-opt-in-${policy}`,
      order: otelFirst,
      policy,
      optIn: true,
    },
  ]),
];

const receiver = new CompositePropagator({
  propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()],
});
const wire = new Map();
const serverRequests = [];
const scripts = await build({
  absWorkingDir: here,
  entryPoints: ['browser.mjs'],
  bundle: true,
  platform: 'browser',
  format: 'esm',
  write: false,
});
const bundle = scripts.outputFiles[0].text;
const manifest = await readFile(join(here, 'package-lock.json'), 'utf8');
const locked = JSON.parse(manifest).packages;
const recordedPackages = [
  ...Object.keys(locked[''].dependencies),
  '@opentelemetry/browser-api',
];
const server = createServer((req, res) => {
  const path = req.url;
  serverRequests.push({
    method: req.method,
    path,
    peer: req.socket.remoteAddress,
  });
  res.setHeader('Cache-Control', 'no-store');
  if (path === '/') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; connect-src 'self'",
    );
    res.end(
      '<!doctype html><meta charset="utf-8"><script type="module" src="/browser.mjs"></script>',
    );
  } else if (path === '/browser.mjs') {
    res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
    res.end(bundle);
  } else if (path === '/favicon.ico') {
    res.writeHead(204).end();
  } else if (
    path.startsWith('/echo/') &&
    req.method === 'GET' &&
    !wire.has(path)
  ) {
    const { rawHeaders, headers } = req;
    const extracted = receiver.extract(
      ROOT_CONTEXT,
      headers,
      defaultTextMapGetter,
    );
    const sentry =
      headers['sentry-trace'] &&
      propagationContextFromHeaders(headers['sentry-trace'], headers.baggage);
    wire.set(path, {
      rawHeaders,
      headers,
      w3cParent: trace.getSpanContext(extracted) ?? null,
      w3cBaggage: Object.fromEntries(
        propagation.getBaggage(extracted)?.getAllEntries() ?? [],
      ),
      sentryParent: sentry?.parentSpanId
        ? {
            traceId: sentry.traceId,
            spanId: sentry.parentSpanId,
            sampled: sentry.sampled,
            dsc: sentry.dsc ?? null,
          }
        : null,
    });
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end(path);
  } else {
    res.writeHead(404).end();
  }
});
const runtime = await mkdtemp(join(here, '.chrome-'));
// Playwright creates an ephemeral Chrome profile using os.tmpdir().
process.env.TMPDIR = runtime;
server.listen(0, '127.0.0.1');
let browser;
const runs = [];
const browserRequestBlocks = [];
const browserErrors = [];
const proof = {
  date: new Date().toISOString(),
  node: process.version,
  platform: `${process.platform}/${process.arch}`,
  packageLockSha256: createHash('sha256').update(manifest).digest('hex'),
  packages: Object.fromEntries(
    recordedPackages.map((name) => [
      name,
      locked[`node_modules/${name}`].version,
    ]),
  ),
  chrome: null,
  origin: null,
  runs,
  serverRequests,
  browserRequestBlocks,
  browserErrors,
};

try {
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  proof.origin = origin;
  browser = await chromium.launch({
    ...(chrome ? { executablePath: chrome } : { channel: 'chrome' }),
    headless: true,
    args: [
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-crash-reporter',
      '--disable-breakpad',
      '--disable-sync',
      '--no-first-run',
      '--no-proxy-server',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    ],
  });
  proof.chrome = browser.version();

  for (const scenario of scenarios) {
    const tab = await browser.newContext({ serviceWorkers: 'block' });
    await tab.route('**/*', async (route) => {
      const target = new URL(route.request().url());
      if (target.origin !== origin) {
        browserRequestBlocks.push(route.request().url());
        await route.abort();
      } else {
        await route.continue();
      }
    });
    const page = await tab.newPage();
    page.on('pageerror', (error) =>
      browserErrors.push({ id: scenario.id, error: error.message }),
    );
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        browserErrors.push({ id: scenario.id, error: msg.text() });
      }
    });
    try {
      await page.goto(origin);
      await page.waitForFunction(
        () => typeof globalThis.runFixture === 'function',
        undefined,
        { timeout: 10000 },
      );
      const pageRun = await page.evaluate(
        (input) => globalThis.runFixture(input),
        {
          order: scenario.order,
          policy: scenario.policy,
          optIn: !!scenario.optIn,
          runId: scenario.id,
          transports,
          baggageInputs: scenario.optIn ? [true] : [false, true],
        },
      );
      runs.push({
        ...scenario,
        ...pageRun,
        pageRows: pageRun.pageRows.map((row) => ({
          ...row,
          wire: wire.get(row.path) ?? null,
        })),
      });
    } finally {
      await tab.close();
    }
  }
  verify(proof);
  console.log(
    `PASS: ${wire.size} same-origin requests in Chrome ${proof.chrome}`,
  );
} finally {
  try {
    await browser?.close();
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(runtime, { recursive: true, force: true });
    if (process.argv.includes('--capture')) {
      await writeFile(
        join(here, 'proof.json'),
        `${JSON.stringify(proof, null, 2)}\n`,
      );
    }
  }
}
