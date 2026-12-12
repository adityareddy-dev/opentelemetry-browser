import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const modes = [
  'sdk-exporter',
  'processors-and-sdk-exporter',
  'explicit-exporter',
  'processors-only',
  'one-component',
  'throwing-filter',
  'all-names',
  'filtered',
];
const faultArg = process.argv[2];
assert(
  [undefined, '--fault=privacy', '--fault=export'].includes(faultArg),
  'Unknown test option',
);
const fault = faultArg?.split('=')[1];
const selectedModes = fault ? ['explicit-exporter'] : modes;
const fixture = fileURLToPath(new URL('.', import.meta.url));
const testProfile = await mkdtemp(join(fixture, '.chrome-'));
const endpoint = '127.0.0.1';
const output = new Map();
const receiverErrors = [];
const networkAttempts = [];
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

let context;
let server;
try {
  const { outputFiles } = await build({
    absWorkingDir: fixture,
    entryPoints: ['browser.mjs'],
    outdir: 'bundle',
    bundle: true,
    splitting: true,
    format: 'esm',
    platform: 'browser',
    jsx: 'automatic',
    keepNames: true,
    write: false,
    define: { 'process.env.NODE_ENV': '"development"' },
  });
  const assets = new Map(
    outputFiles.map((file) => [`/${basename(file.path)}`, file.contents]),
  );

  // Serve the local page and accept OTLP/HTTP JSON in the same process.
  // This endpoint captures the actual POST data. It has no Collector pipeline.
  server = createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, `http://${endpoint}`);
    if (req.method === 'POST' && pathname === '/v1/logs') {
      try {
        const chunks = [];
        for await (const chunk of req) {
          chunks.push(chunk);
        }
        const contentType = req.headers['content-type'];
        assert.match(contentType ?? '', /^application\/json(?:;|$)/);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        assert(Array.isArray(body.resourceLogs), 'Expected OTLP resourceLogs');
        const mode = searchParams.get('mode');
        assert(
          selectedModes.includes(mode),
          `Unexpected receiver mode ${mode}`,
        );
        const batches = output.get(mode) ?? [];
        batches.push({ contentType, body });
        output.set(mode, batches);
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      } catch (error) {
        receiverErrors.push(error.message);
        res.writeHead(400).end('Invalid OTLP/HTTP JSON');
      }
      return;
    }
    if (pathname === '/') {
      res
        .writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-security-policy':
            "default-src 'none'; script-src 'self'; connect-src 'self'",
        })
        .end(
          '<!doctype html><title>React INP replay</title><div id="root"></div><script type="module" src="/browser.js"></script>',
        );
    } else if (pathname === '/favicon.ico') {
      res.writeHead(204).end();
    } else if (pathname === '/background') {
      res
        .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        .end('<!doctype html><title>Navigation destination</title>');
    } else if (assets.has(pathname)) {
      res
        .writeHead(200, { 'content-type': 'text/javascript' })
        .end(assets.get(pathname));
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, endpoint, resolve);
  });
  const origin = `http://${endpoint}:${server.address().port}`;

  context = await chromium.launchPersistentContext(testProfile, {
    channel: 'chrome',
    headless: true,
    serviceWorkers: 'block',
    ...(process.env.CHROME_PATH
      ? { executablePath: process.env.CHROME_PATH }
      : {}),
  });
  context.on('request', (request) => {
    const url = request.url();
    if (new URL(url).origin !== origin) {
      networkAttempts.push(url);
    }
  });
  context.setDefaultTimeout(10_000);

  const browserVersion = await context.browser()?.version();
  const browserMajor = await context
    .pages()[0]
    .evaluate(() => navigator.userAgent.match(/Chrome\/([\d.]+)/)?.[1]);
  const report = {
    node: process.version,
    chrome: browserVersion ?? browserMajor,
    receiver: `${origin}/v1/logs`,
    packages: JSON.parse(
      await readFile(new URL('./package.json', import.meta.url), 'utf8'),
    ).dependencies,
    cases: {},
  };

  for (const mode of selectedModes) {
    const pageErrors = [];
    const page = await context.newPage();
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.goto(
      `${origin}/?${new URLSearchParams({ mode, ...(fault ? { fault } : {}) })}`,
    );
    await page.bringToFront();
    await page.waitForFunction(
      () => document.visibilityState === 'visible' && window.testPage,
    );
    await page.getByRole('button', { name: 'Run an interaction (0)' }).click();
    await page
      .getByRole('button', { name: 'Run an interaction (1)' })
      .waitFor();
    await page.waitForFunction(() => {
      const { report, eventTimings } = window.testPage.read();
      return (
        report?.duration >= 100 &&
        eventTimings.some(
          (entry) => entry.interactionId === report.interactionId,
        )
      );
    });
    // web-vitals processes the observed entries in an idle callback. Give
    // that task a turn before triggering its visibilitychange flush.
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestIdleCallback(() => resolve(), { timeout: 1000 }),
        ),
    );
    assert.equal(
      receivedRecords(mode).filter(isInp).length,
      0,
      `${mode}: INP arrived before Chrome hid the page`,
    );

    await page.goto(`${origin}/background`);
    const observed = await page.evaluate(() =>
      JSON.parse(sessionStorage.getItem('before-navigation')),
    );
    assert(observed, `${mode}: expected Chrome to hide the original document`);
    if (mode !== 'processors-only' && fault !== 'export') {
      await waitForInp(mode);
    }
    await page.close();

    assert.deepEqual(pageErrors, [], `${mode}: page errors`);
    assert.deepEqual(receiverErrors, [], `${mode}: receiver errors`);
    assert.deepEqual(
      networkAttempts,
      [],
      `${mode}: non-loopback requests attempted`,
    );
    assert.equal(
      observed.trustedClick,
      true,
      `${mode}: expected trusted Chrome input`,
    );
    assert.equal(
      observed.trustedVisibilityEvent,
      true,
      `${mode}: expected native visibility event`,
    );
    const interactions = observed.eventTimings.filter(
      (entry) =>
        entry.interactionId === observed.report.interactionId &&
        entry.duration >= 100,
    );
    assert(
      interactions.length > 0,
      `${mode}: expected native Event Timing for the report`,
    );

    const batches = output.get(mode) ?? [];
    const records = receivedRecords(mode);
    const inp = records.filter(isInp);
    if (mode === 'processors-only') {
      assert.equal(batches.length, 0, `${mode}: unexpected OTLP POST`);
      assert.equal(
        observed.observedInp.length,
        1,
        `${mode}: processors must see one final INP`,
      );
      assert.equal(observed.observedInp[0][`${prefix}status`], 'matched');
      assertFiltered(observed.observedInp[0], mode);
    } else {
      assert.equal(
        inp.length,
        1,
        `${mode}: expected exactly one INP at the HTTP receiver`,
      );
      const [{ attrs, resource, scope, wire }] = inp;
      assert.equal(resource['service.name'], 'browser-react-inp');
      assert.equal(
        scope.name,
        '@opentelemetry/browser-instrumentation/web-vitals',
      );
      assert.equal(
        scope.version,
        report.packages['@opentelemetry/browser-instrumentation'],
      );
      assert.equal(wire.eventName, 'browser.web_vital');
      assert.equal(attrs['browser.web_vital.value'], observed.report.duration);
      assert.equal(typeof attrs['browser.web_vital.id'], 'string');
      const startTime = Number(wire.timeUnixNano) / 1e6 - observed.timeOrigin;
      assert(
        interactions.some((entry) => Math.abs(entry.startTime - startTime) < 1),
        `${mode}: OTLP timestamp must match an actual Event Timing entry`,
      );
      assert.equal(
        wire.body,
        undefined,
        `${mode}: raw attribution body escaped`,
      );
      assert(
        !Object.keys(attrs).some((key) =>
          key.startsWith('browser.web_vital.inp.'),
        ),
        `${mode}: optional instrumentation attribution escaped`,
      );
      const nonInp = records.filter((record) => !isInp(record));
      assert(nonInp.length > 0, `${mode}: expected ordinary web-vital records`);
      assert(
        nonInp.every((record) => enrichmentKeys(record.attrs).length === 0),
        `${mode}: ordinary vitals picked up INP enrichment`,
      );
      if (mode === 'sdk-exporter') {
        assert.equal(
          enrichmentKeys(attrs).length,
          0,
          `${mode}: expected base INP only`,
        );
      } else {
        assert.equal(
          attrs[`${prefix}status`],
          'matched',
          `${mode}: expected real React enrichment`,
        );
        assert(
          Number(attrs[`${prefix}blame.ms`]) > 0,
          `${mode}: expected positive blame duration`,
        );
        assert.equal(attrs[`${prefix}commits.count`], 1);
        if (mode === 'one-component') {
          assert.equal(
            attrs[`${prefix}target.components`],
            'PrivateCounterCanary',
          );
          assert.doesNotMatch(
            JSON.stringify(batches),
            /PrivateHandlerCanary|private-target-canary/,
          );
        } else if (mode === 'all-names') {
          assert.equal(attrs[`${prefix}handler`], 'PrivateHandlerCanary');
          assert.match(
            attrs[`${prefix}target.components`] ?? '',
            /PrivateCounterCanary/,
            `${mode}: expected a real captured component name`,
          );
          assert(
            enrichmentKeys(attrs).some(
              (key) => !safeFields.has(key.slice(prefix.length)),
            ),
            `${mode}: privacy control must exercise a dropped key`,
          );
        } else {
          assertFiltered(attrs, mode);
          assert.doesNotMatch(
            JSON.stringify(batches),
            /Private(?:Counter|Handler)Canary|private-target-canary/,
            `${mode}: synthetic private name escaped`,
          );
        }
      }
    }

    report.cases[mode] = {
      trustedClick: observed.trustedClick,
      hidden: observed.hidden,
      trustedVisibilityEvent: observed.trustedVisibilityEvent,
      nativeEventTimings: interactions,
      runtimeReport: observed.report,
      timeOrigin: observed.timeOrigin,
      otlpPosts: batches.length,
      otlp: batches.map(({ body }) => ({
        endpoint: '/v1/logs',
        payload: body,
      })),
      contentTypes: [...new Set(batches.map((batch) => batch.contentType))],
      otherVitals: records
        .filter((record) => !isInp(record))
        .map((record) => record.attrs['browser.web_vital.name']),
      receivedInp: inp.map(({ resource, scope, wire }) => ({
        service: resource['service.name'],
        scope,
        wire,
      })),
      ...(mode === 'processors-only'
        ? { processedInp: observed.observedInp }
        : {}),
    };
  }
  for (const mode of selectedModes) {
    assert.equal(
      receivedRecords(mode).filter(isInp).length,
      mode === 'processors-only' ? 0 : 1,
      `${mode}: unexpected late INP delivery`,
    );
  }
  assert.deepEqual(receiverErrors, []);
  assert.deepEqual(networkAttempts, []);
  console.log(JSON.stringify(report, null, 2));
} finally {
  try {
    await context?.close();
  } finally {
    if (server?.listening) {
      await new Promise((resolve) => server.close(resolve));
    }
    await rm(testProfile, { recursive: true, force: true });
  }
}

async function waitForInp(mode) {
  const deadline = Date.now() + 3000;
  while (!receivedRecords(mode).some(isInp) && Date.now() < deadline) {
    await delay(25);
  }
}

function receivedRecords(mode) {
  return (output.get(mode) ?? []).flatMap(({ body }) =>
    body.resourceLogs.flatMap((resource) =>
      resource.scopeLogs.flatMap((scope) =>
        scope.logRecords.map((wire) => ({
          resource: attributes(resource.resource.attributes),
          scope: scope.scope,
          wire,
          attrs: attributes(wire.attributes),
        })),
      ),
    ),
  );
}

function isInp(record) {
  return record.attrs['browser.web_vital.name'] === 'inp';
}

function attributes(items) {
  return Object.fromEntries(
    items.map(({ key, value }) => [key, Object.values(value)[0]]),
  );
}
function enrichmentKeys(attrs) {
  return Object.keys(attrs).filter((key) => key.startsWith(prefix));
}
function assertFiltered(attrs, mode) {
  const escaped = enrichmentKeys(attrs).filter(
    (key) => !safeFields.has(key.slice(prefix.length)),
  );
  assert.deepEqual(
    escaped,
    [],
    `${mode}: unexpected names/details in the exported INP`,
  );
}
