import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const { outputFiles } = await build({
  entryPoints: ['browser.mjs'],
  bundle: true,
  write: false,
});
let responseGate;
const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  if (path === '/test.js') {
    return res
      .writeHead(200, { 'Content-Type': 'application/javascript' })
      .end(outputFiles[0].contents);
  }
  if (path === '/a') {
    return res
      .writeHead(200, { 'Content-Type': 'text/html' })
      .end(
        '<!doctype html><style>h1 {font:64px system-ui}</style><button>Change page</button><h1>A: product catalogue</h1><script src="/test.js"></script>',
      );
  }
  if (path.startsWith('/data/')) {
    if (responseGate) {
      await responseGate.promise;
    }
    return res.writeHead(200, { 'Cache-Control': 'no-store' }).end('ok');
  }
  res.writeHead(404).end();
});

function compare({ hard, actions, observed, entries, spans }, bind, delayed) {
  const ids = [hard, ...observed.map((n) => n.id)];
  const visits = ['A1', 'B1', 'A2'];
  assert.equal(new Set(ids).size, 3);
  assert(ids.every((id) => id > 0));
  assert.equal(entries.length, 4);
  assert.equal(spans.length, 4);
  const rows = [];
  for (const [i, n] of observed.entries()) {
    assert(n.interaction > 0 && n.start <= actions[i].input + 1);
    assert(i === 0 ? actions[i].url < n.paint : actions[i].url > n.paint);
    for (const kind of ['route', 'callback']) {
      const path = `/data/${kind}/${i + 1}`;
      const resource = entries.find((e) => e.path === path);
      const span = spans.find((s) => s.path === path);
      assert.equal(span.status, 200);
      assert.equal(resource.interaction, null);
      for (const item of [span, resource]) {
        assert(item.start >= n.start && item.start < n.delivered);
      }
      assert.equal(span.id, ids[i]);
      assert.equal(resource.end >= n.delivered, delayed);
      assert.equal(resource.id, ids[delayed ? i + 1 : i]);
      const current = observed.findLast((entry) => entry.start <= span.start);
      const expected = kind === 'route' ? visits[i + 1] : visits[i];
      assert.equal(span.visit, bind ? expected : null);
      rows.push({
        path,
        expected,
        atStart: visits[ids.indexOf(span.id)],
        resource: visits[ids.indexOf(resource.id)],
        byTime: visits[ids.indexOf(current.id)],
        explicit: span.visit,
      });
    }
  }
  for (const method of ['atStart', 'resource', 'byTime', 'explicit']) {
    const matches = rows.filter((row) => row.expected === row[method]).length;
    assert.equal(matches, method === 'explicit' ? (bind ? 4 : 0) : 2);
  }
  return rows;
}

const browser = await chromium.launch({ channel: 'chrome' });
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const results = [];
  for (const { bind, delayed } of [
    { bind: false, delayed: false },
    { bind: true, delayed: false },
    { bind: false, delayed: true },
    { bind: true, delayed: true },
  ]) {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.setDefaultTimeout(10000);
    await page.goto(
      'http://127.0.0.1:' +
        server.address().port +
        '/a' +
        (bind ? '?bind' : ''),
    );
    assert(
      await page.evaluate(() =>
        PerformanceObserver.supportedEntryTypes.includes('soft-navigation'),
      ),
      'Chrome must expose soft-navigation entries',
    );
    for (const [i, next] of ['B1', 'A2'].entries()) {
      responseGate = delayed ? Promise.withResolvers() : undefined;
      await page.evaluate(() => window.arm());
      await page.locator('button').click();
      if (delayed) {
        await page.waitForFunction(
          (count) => window.read().observed.length === count,
          i + 1,
        );
        responseGate.resolve();
      }
      await page.waitForFunction(
        ([count, next]) => {
          const r = window.read();
          return (
            r.active === next &&
            r.observed.length === count &&
            r.spans.length === 2 * count &&
            r.entries.length === 2 * count
          );
        },
        [i + 1, next],
      );
    }
    assert.deepEqual(errors, []);
    const capture = await page.evaluate(() => window.read());
    results.push({
      bind,
      delayed,
      rows: compare(capture, bind, delayed),
      capture,
    });
    await page.close();
  }
  console.log(JSON.stringify({ browser: browser.version(), results }, null, 2));
} finally {
  responseGate?.resolve();
  await browser.close();
  server.closeAllConnections();
  server.close();
}
