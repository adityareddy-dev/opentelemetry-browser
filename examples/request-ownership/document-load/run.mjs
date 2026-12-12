import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { build, stop } from 'esbuild';
import { chromium } from 'playwright-core';
import { serve } from './fixture.mjs';
import { verify } from './verify.mjs';

async function waitFor(page, label, predicate) {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const state = await page.evaluate(() => {
      if (window.fixture?.error) {
        throw new Error(window.fixture.error);
      }
      return window.fixture?.snapshot?.();
    });
    if (state && predicate(state)) {
      return state;
    }
    await delay(20);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function capture(chrome, server, mode) {
  const context = await chrome.newContext();
  const page = await context.newPage();
  const consoleMessages = [];
  const pageErrors = [];
  const wireStart = server.wire.length;
  const otlpStart = server.otlp.length;
  page.on('console', (message) => {
    if (message.text().startsWith('fixture:')) {
      consoleMessages.push(message.text());
    }
  });
  page.on('pageerror', (error) => pageErrors.push(String(error)));

  try {
    await page.goto(`${server.origin}/case/${mode}`, { waitUntil: 'commit' });
    await waitFor(
      page,
      'pre-load fetch and pending image',
      ({ stages }) => stages['before-release'] && server.hasGate(mode),
    );
    server.releaseGate(mode);
    await page.waitForLoadState('load');
    await waitFor(page, 'document span', ({ spans }) =>
      spans.some((span) => span.name === 'documentLoad'),
    );
    await page.evaluate(() => window.fixture.late());
    // The SDK and PerformanceObserver export asynchronously. Wait for the
    // expected observations before shutdown drains the actual OTLP exporters.
    const browser = await waitFor(
      page,
      'late span and timing logs',
      ({ spans, logs }) =>
        spans.some((span) => span.url?.endsWith('/post-load')) &&
        logs.some((log) => log.eventName === 'browser.navigation_timing') &&
        logs.some((log) => log.url?.endsWith('/post-load-image')),
    );
    await page.evaluate(() => window.fixture.shutdown());
    await server.flush();
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(server.errors, []);
    return {
      mode,
      origin: server.origin,
      browser,
      consoleMessages,
      wire: server.wire.slice(wireStart),
      otlp: server.otlp.slice(otlpStart),
    };
  } catch (error) {
    throw new Error(`${mode} capture failed: ${error.message}`, {
      cause: { error, pageErrors, serverErrors: server.errors },
    });
  } finally {
    await context.close();
  }
}

const here = new URL('./', import.meta.url);
const manifest = JSON.parse(
  await readFile(new URL('package.json', here), 'utf8'),
);
const temp = await mkdtemp(fileURLToPath(new URL('.chrome-', here)));
const originalTmp = process.env.TMPDIR;
process.env.TMPDIR = temp;
let server;
let chrome;
try {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL('browser.mjs', here))],
    bundle: true,
    platform: 'browser',
    format: 'esm',
    write: false,
  });
  stop();
  server = await serve(bundle.outputFiles[0].contents);
  chrome = await chromium.launch(
    process.env.CHROME_BIN
      ? { executablePath: process.env.CHROME_BIN }
      : { channel: 'chrome' },
  );

  const report = {
    node: process.version,
    chrome: chrome.version(),
    dependencies: manifest.dependencies,
    cases: [],
  };
  const failures = [];
  for (const mode of ['known', 'absent']) {
    const raw = await capture(chrome, server, mode);
    try {
      report.cases.push({ mode, summary: verify(raw), raw });
    } catch (error) {
      failures.push(error);
      report.cases.push({ mode, assertionFailure: error.message, raw });
    }
  }
  console.log(JSON.stringify(report, null, 2));
  if (failures.length) {
    throw new AggregateError(failures, 'Trace adoption assertions failed');
  }
} finally {
  try {
    await chrome?.close();
  } finally {
    try {
      await server?.close();
    } finally {
      stop();
      if (originalTmp === undefined) {
        delete process.env.TMPDIR;
      } else {
        process.env.TMPDIR = originalTmp;
      }
      await rm(temp, { recursive: true, force: true });
    }
  }
}
