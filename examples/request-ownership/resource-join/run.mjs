import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { build, stop } from 'esbuild';
import { chromium, firefox } from 'playwright-core';
import { verify } from './verify.mjs';

const { outputFiles } = await build({
  entryPoints: ['browser.mjs'],
  bundle: true,
  write: false,
});
stop();
let capture, gates;
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/a') {
    return res
      .writeHead(200, { 'content-type': 'text/html' })
      .end(
        '<!doctype html><style>h1 {font:64px system-ui}</style><button>Change</button><h1>A: product catalogue</h1><script src="/test.js"></script>',
      );
  }
  if (url.pathname === '/test.js') {
    return res
      .writeHead(200, { 'content-type': 'application/javascript' })
      .end(outputFiles[0].contents);
  }
  let body = '';
  for await (const chunk of req) {
    body += chunk;
  }
  if (url.pathname === '/data' && ['route', 'callback'].includes(body)) {
    const bytes = 10 * gates.step + (body === 'route' ? 1 : 2);
    capture.wire.push({
      kind: body,
      step: gates.step,
      traceparent: req.headers.traceparent,
      bytes,
    });
    if (capture.wire.length === 2 * gates.step) {
      gates.pair.resolve();
    }
    await gates[body].promise;
    return res
      .writeHead(200, {
        'Content-Type': 'text/plain',
        'Cache-Control': 'no-store',
      })
      .end('x'.repeat(bytes));
  }
  if (url.pathname === '/v1/traces' || url.pathname === '/v1/logs') {
    capture.otlp.push({ path: url.pathname, payload: JSON.parse(body) });
    return res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  }
  res.writeHead(404).end();
});
const fallback = process.argv.includes('--firefox');
const browser = fallback
  ? await firefox.launch()
  : await chromium.launch({ channel: 'chrome' });
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const report = {
    [fallback ? 'firefox' : 'chrome']: browser.version(),
    cases: [],
  };
  for (const bind of [false, true]) {
    for (const first of ['route', 'callback']) {
      const page = await browser.newPage();
      page.setDefaultTimeout(7500);
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      capture = { bind, first, origin, wire: [], otlp: [] };
      await page.goto(`${origin}/a${bind ? '?owner' : ''}`);
      assert.equal(
        await page.evaluate(() => window.snapshot().soft),
        !fallback,
      );
      for (const step of [1, 2]) {
        gates = {
          step,
          pair: Promise.withResolvers(),
          route: Promise.withResolvers(),
          callback: Promise.withResolvers(),
        };
        await page.evaluate(() => window.arm());
        await page.locator('button').click();
        if (fallback) {
          let timeout;
          try {
            await Promise.race([
              gates.pair.promise,
              new Promise((_, reject) => {
                timeout = setTimeout(
                  () => reject(new Error('missing request pair')),
                  7500,
                );
              }),
            ]);
          } finally {
            clearTimeout(timeout);
          }
        } else {
          await page.waitForFunction(
            (s) => window.snapshot().observed.length === s,
            step,
          );
        }
        for (const [index, kind] of [
          first,
          first === 'route' ? 'callback' : 'route',
        ].entries()) {
          gates[kind].resolve();
          await page.waitForFunction(
            (count) => {
              const state = window.snapshot();
              return (
                state.spanCount === count &&
                state.resources.length === count &&
                state.logCount === count
              );
            },
            (step - 1) * 2 + index + 1,
          );
        }
      }
      capture.native = await page.evaluate(() => window.snapshot());
      await page.evaluate(() => window.finish());
      assert.deepEqual(errors, []);
      await page.close();
      report.cases.push(capture);
    }
  }
  if (process.argv.includes('--capture')) {
    console.log(JSON.stringify(report, null, 2));
  }
  const results = verify(report);
  if (!process.argv.includes('--capture')) {
    console.table(
      results.flatMap(({ bind, first, rows }) =>
        rows.map((row) => ({ bind, first, ...row })),
      ),
    );
  }
} finally {
  gates?.route.resolve();
  gates?.callback.resolve();
  await browser.close();
  server.closeAllConnections();
  server.close();
}
