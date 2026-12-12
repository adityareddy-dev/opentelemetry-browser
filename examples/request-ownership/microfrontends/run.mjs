import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const bundles = new Map();
for (const id of ['shell', 'A1', 'A2', 'B']) {
  const { outputFiles } = await build({
    entryPoints: ['frontend.mjs'],
    format: 'esm',
    bundle: true,
    write: false,
  });
  bundles.set(`/${id}.js`, outputFiles[0].contents);
}
const wire = [];
const server = createServer((req, res) => {
  if (req.url === '/') {
    return res
      .writeHead(200, { 'Content-Type': 'text/html' })
      .end('<!doctype html><body>');
  }
  if (bundles.has(req.url)) {
    return res
      .writeHead(200, { 'Content-Type': 'text/javascript' })
      .end(bundles.get(req.url));
  }
  if (req.url.startsWith('/api/')) {
    wire.push({ path: req.url, traceparent: req.headers.traceparent });
    return res.end('ok');
  }
  res.writeHead(404).end();
});
const browser = await chromium.launch({ channel: 'chrome' });
const results = [];
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  for (const mode of [
    'single',
    'per-app',
    'shell-unbound',
    'shell-bound',
    'shell-await',
    'shell-reenter',
  ]) {
    wire.length = 0;
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    const records = await page.evaluate(async (mode) => {
      window.records = [];
      window.mode = mode;
      window.bindOwner = mode !== 'shell-unbound';
      const apps = [];
      async function load(id) {
        const { install } = await import(`/${id}.js`);
        const shell = id === 'shell';
        const app = install(id, shell, shell === mode.startsWith('shell-'));
        apps.push(app);
        return app;
      }
      await load('shell');
      const first = await load('A1');
      const a = first.mount()();
      const actions = [a];
      if (mode !== 'single') {
        const other = await load('B');
        const b = other.mount()();
        first.unmount();
        const second = await load('A2');
        const again = second.mount()();
        actions.push(b, again);
        // Release the old A1 after its replacement has mounted. B finishes last.
        again.release();
      }
      a.release();
      if (actions.length === 3) {
        actions[1].release();
      }
      await Promise.all(actions.map((a) => a.done));
      for (const app of apps) {
        app.unmount?.();
      }
      await Promise.all(apps.map((app) => app.shutdown()));
      return window.records;
    }, mode);
    await page.close();
    const ids = mode === 'single' ? ['A1'] : ['A1', 'B', 'A2'];
    const requests = records.filter((r) => r.path);
    const actions = records.filter((r) => r.name.startsWith('action '));
    assert.equal(new Set(actions.map((a) => a.trace)).size, ids.length);
    for (const id of ids) {
      for (const kind of ['mount', 'action']) {
        const selected = records.filter((r) => r.name === `${kind} ${id}`);
        assert.equal(selected.length, 1);
        assert.equal(selected[0].owner, id);
        assert.equal(selected[0].provider, id);
      }
    }
    assert.equal(wire.length, ids.length * 2);
    assert.equal(new Set(wire.map((r) => r.path)).size, wire.length);
    const rows = wire.map(({ path, traceparent }) => {
      const [, , id, phase] = path.split('/');
      const action = actions.find((a) => a.owner === id);
      const spans = requests.filter((s) => s.path === path);
      const wireSpans = spans.filter(
        (s) => traceparent === `00-${s.trace}-${s.span}-01`,
      );
      assert.equal(wireSpans.length, 1);
      const unknown =
        ['shell-unbound', 'shell-await'].includes(mode) && phase === 'delayed';
      const direct = spans.filter(
        (s) => s.parent === action.span && s.trace === action.trace,
      );
      assert.equal(direct.length, unknown ? 0 : 1);
      if (unknown) {
        assert.equal(spans[0].parent, null);
        assert(!actions.some((a) => a.trace === spans[0].trace));
      }
      assert(spans.every((s) => s.owner === (unknown ? null : id)));
      if (mode === 'per-app') {
        const previous = phase === 'sync' && id !== 'A2';
        const names =
          id === 'A1' && previous
            ? ['A1']
            : previous
              ? ['A1', 'B']
              : ['A2', 'B'];
        assert.deepEqual(spans.map((s) => s.provider).sort(), names);
        if (spans.length === 2) {
          assert.equal(wireSpans[0].parent, direct[0].span);
        }
      } else {
        assert.equal(spans.length, 1);
        assert.equal(spans[0].provider, mode === 'single' ? 'A1' : 'shell');
      }
      return {
        path,
        traceparent,
        owner: wireSpans[0].owner,
        spans: spans.length,
        wireProvider: wireSpans[0].provider,
      };
    });
    assert.equal(requests.length, mode === 'per-app' ? 11 : wire.length);
    results.push({ mode, rows, records });
  }
  console.log(JSON.stringify({ chrome: browser.version(), results }, null, 2));
} finally {
  await browser.close();
  server.closeAllConnections();
  server.close();
}
