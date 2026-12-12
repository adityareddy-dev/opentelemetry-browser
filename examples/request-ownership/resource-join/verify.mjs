import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

function one(rows, predicate, label) {
  const matches = rows.filter(predicate);
  assert.equal(matches.length, 1, label);
  return matches[0];
}
function field(record, name) {
  const values = (record.attributes ?? []).filter((a) => a.key === name);
  assert(values.length <= 1, `duplicate attribute ${name}`);
  const v = values[0]?.value;
  return (
    v?.stringValue ?? (v?.intValue == null ? undefined : Number(v.intValue))
  );
}
function linked(left, right) {
  return left.traceId === right.traceId && left.spanId === right.spanId;
}

export function visitFor(timing, spans) {
  if (!timing.traceId || !timing.spanId) {
    return null;
  }
  const matches = spans.filter((span) => linked(span, timing));
  return matches.length === 1
    ? (field(matches[0], 'example.visit') ?? null)
    : null;
}

function check({ native, origin, wire, otlp, first, bind }, fallback) {
  const spans = [];
  const logs = [];
  for (const { path, payload } of otlp) {
    if (path === '/v1/traces') {
      for (const resource of payload.resourceSpans) {
        for (const group of resource.scopeSpans) {
          spans.push(...group.spans);
        }
      }
    } else {
      assert.equal(path, '/v1/logs');
      for (const resource of payload.resourceLogs) {
        for (const group of resource.scopeLogs) {
          logs.push(...group.logRecords);
        }
      }
    }
  }
  assert.equal(spans.length, 5);
  assert.equal(logs.length, 8);
  assert.equal(wire.length, 4);
  assert.equal(native.resources.length, 4);
  assert.equal(native.observed.length, fallback ? 0 : 2);
  const parent = one(spans, (s) => s.name === 'session', 'shared parent');
  assert.equal(new Set(spans.map((s) => s.spanId)).size, 5);
  assert.equal(new Set(wire.map((r) => r.traceparent)).size, 4);
  assert.equal(new Set(wire.map((r) => r.bytes)).size, 4);
  const ids = [native.hard, ...native.observed.map((n) => n.id)];
  const visits = ['A1', 'B1', 'A2'];
  if (fallback) {
    assert.equal(native.soft, false);
    assert.equal(native.hard, undefined);
  } else {
    assert(ids.every((id) => id > 0));
    assert.equal(new Set(ids).size, 3);
  }
  const rows = [];
  for (const index of [0, 1]) {
    const nav = native.observed[index];
    const pair = [];
    if (!fallback) assert(nav.interaction > 0);
    for (const kind of ['route', 'callback']) {
      const step = index + 1;
      const expected = visits[kind === 'route' ? step : index];
      const req = one(
        wire,
        (r) => r.kind === kind && r.step === step,
        'HTTP request',
      );
      const entry = one(
        native.resources,
        (r) => r.bytes === req.bytes,
        'native timing',
      );
      if (!fallback) {
        assert(
          entry.start >= nav.start &&
            entry.start < nav.delivered &&
            entry.end >= nav.delivered,
        );
      }
      assert.equal(entry.id, nav?.id);
      assert.equal(entry.interaction, null);
      pair.push({ kind, end: entry.end });

      // The receiver can join using IDs alone. Body sizes independently identify the two responses.
      const timing = one(
        logs,
        (l) =>
          l.eventName === 'browser.resource_timing' &&
          field(l, 'browser.resource_timing.decoded_body_size') === req.bytes,
        'resource timing',
      );
      const span = one(
        spans,
        (s) => linked(s, timing),
        'timing to client span',
      );
      assert.equal(span.kind, 3);
      assert.equal(span.parentSpanId, parent.spanId);
      assert.equal(span.traceId, parent.traceId);
      assert.equal(
        req.traceparent,
        `00-${span.traceId}-${span.spanId}-01`,
        'wire to timing',
      );
      assert.equal(field(span, 'url.full'), `${origin}/data`);
      assert.equal(field(timing, 'url.full'), `${origin}/data`);
      assert.equal(field(span, 'http.response.status_code'), 200);
      const app = one(
        logs,
        (l) => l.eventName === 'example.request' && linked(l, span),
        'request hook log',
      );
      const owner = field(span, 'example.visit');
      assert.equal(owner, bind ? expected : undefined, 'app visit on span');
      const joined = visitFor(timing, spans);
      assert.equal(joined, bind ? expected : null);
      assert.equal(visitFor(timing, [...spans, span]), null);
      assert.equal(
        visitFor({ ...timing, traceId: '0'.repeat(32) }, spans),
        null,
      );
      assert.equal(visitFor({ ...timing, spanId: undefined }, spans), null);
      assert.equal(visitFor(timing, [parent]), null);
      assert.equal(
        field(app, 'example.visit'),
        owner,
        'app visit on synchronous request log',
      );
      assert.equal(
        field(timing, 'example.visit'),
        undefined,
        'app visit at resource emission',
      );
      assert.equal(field(span, 'example.at_start'), ids[index]);
      assert.equal(field(app, 'example.at_emit'), ids[index]);
      assert.equal(field(timing, 'example.at_emit'), nav?.id);
      rows.push({
        step,
        kind,
        expected,
        atStart: fallback ? null : visits[index],
        atEmit: fallback ? null : visits[step],
        joined,
      });
    }
    pair.sort((a, b) => a.end - b.end);
    assert(pair[0].end < pair[1].end);
    assert.equal(pair[0].kind, first, 'response order');
  }
  return rows;
}
export function verify(report) {
  assert.equal(report.cases.length, 4);
  const results = [];
  for (const bind of [false, true]) {
    for (const first of ['route', 'callback']) {
      const sample = one(
        report.cases,
        (c) => c.bind === bind && c.first === first,
        'scenario',
      );
      const rows = check(sample, Boolean(report.firefox));
      results.push({ bind, first, rows });
    }
  }
  return results;
}
if (import.meta.main) {
  console.log(
    JSON.stringify(
      verify(JSON.parse(readFileSync(process.argv[2], 'utf8'))),
      null,
      2,
    ),
  );
}
