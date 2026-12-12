import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

function w3cValue({ traceId, spanId }) {
  return `00-${traceId}-${spanId}-01`;
}

function rawValues(headers, name) {
  return headers.filter(
    (_, i) => i % 2 === 1 && headers[i - 1].toLowerCase() === name,
  );
}

export function verify(proof) {
  assert.deepEqual(proof.browserErrors, []);
  assert.deepEqual(proof.browserRequestBlocks, []);
  assert.equal(proof.runs.length, 15);
  assert.equal(new Set(proof.runs.map((run) => run.id)).size, 15);
  const paths = [];
  for (const scenario of proof.runs) {
    const { id, order, policy, pageRows, optIn } = scenario;
    const hasSentry = order.includes('sentry');
    const hasOtel = order.includes('otel');
    const sentryRunsFirst = hasSentry && hasOtel && order[1] === 'sentry';
    const skipComposite = sentryRunsFirst && policy === 'skip-composite';
    const skipTrace = sentryRunsFirst && optIn && policy === 'append-baggage';
    assert.deepEqual(
      scenario.setup,
      order.map((name) => ({
        name,
        wrappedFetch: true,
        wrappedXhrSend: true,
      })),
      id,
    );
    assert.equal(scenario.resolvedTraceparent ?? null, optIn ? true : null, id);
    assert.equal(scenario.envelopes.length > 0, hasSentry, id);
    assert.equal(pageRows.length, optIn ? 3 : 6, id);

    for (const row of pageRows) {
      const { path, wire, otel, sentry, beforeInject } = row;
      paths.push(path);
      assert.ok(wire, path);
      assert.equal(wire.headers['sec-fetch-site'], 'same-origin', path);
      assert.deepEqual(
        rawValues(wire.rawHeaders, 'baggage'),
        wire.headers.baggage === undefined ? [] : [wire.headers.baggage],
        path,
      );
      assert.equal(otel.length, Number(hasOtel), path);
      assert.equal(sentry.length, Number(hasSentry), path);
      if (hasSentry) {
        assert.deepEqual(
          rawValues(wire.rawHeaders, 'sentry-trace'),
          [`${sentry[0].traceId}-${sentry[0].spanId}-1`],
          path,
        );
        assert.equal(wire.sentryParent.traceId, sentry[0].traceId, path);
        assert.equal(wire.sentryParent.spanId, sentry[0].spanId, path);
        assert.equal(wire.sentryParent.sampled, true, path);
      } else {
        assert.equal(wire.sentryParent, null, path);
        assert.deepEqual(rawValues(wire.rawHeaders, 'sentry-trace'), [], path);
      }

      const isXhr = path.includes('/xhr/');
      const hasBaggageInput = path.endsWith('/otel-baggage');
      const expectOtelBaggage = hasOtel && hasBaggageInput && !skipComposite;
      const expectDsc =
        hasSentry &&
        !(
          sentryRunsFirst &&
          policy === 'released' &&
          hasBaggageInput &&
          !isXhr
        );
      assert.equal(
        wire.w3cBaggage['fixture-otel']?.value,
        expectOtelBaggage ? 'local' : undefined,
        path,
      );
      assert.equal(
        wire.w3cBaggage['sentry-trace_id']?.value,
        expectDsc ? sentry[0].traceId : undefined,
        path,
      );
      assert.equal(
        wire.sentryParent?.dsc?.trace_id,
        expectDsc ? sentry[0].traceId : undefined,
        path,
      );
      if (expectDsc) {
        assert.equal(wire.sentryParent.dsc.release, 'example-loopback', path);
        assert.equal(
          wire.w3cBaggage['sentry-release'].value,
          'example-loopback',
          path,
        );
      }

      const duplicate =
        sentryRunsFirst && optIn && isXhr && policy === 'released';
      const expectedParent =
        duplicate || (skipComposite && !optIn)
          ? undefined
          : skipTrace || (skipComposite && optIn) || (!hasOtel && optIn)
            ? sentry[0]
            : otel[0]?.ctx;
      const expectedTraceparent = duplicate
        ? [`${w3cValue(sentry[0])}, ${w3cValue(otel[0].ctx)}`]
        : expectedParent
          ? [w3cValue(expectedParent)]
          : [];
      assert.deepEqual(
        rawValues(wire.rawHeaders, 'traceparent'),
        expectedTraceparent,
        path,
      );
      assert.deepEqual(
        wire.w3cParent,
        expectedParent
          ? {
              traceId: expectedParent.traceId,
              spanId: expectedParent.spanId,
              traceFlags: 1,
              isRemote: true,
            }
          : null,
        path,
      );
      if (hasOtel && hasSentry) {
        assert.notEqual(otel[0].ctx.traceId, sentry[0].traceId, path);
      }

      if (policy === 'released') {
        assert.deepEqual(beforeInject, [], path);
      } else {
        assert.equal(beforeInject.length, 1, path);
        const [audit] = beforeInject;
        assert.deepEqual(
          [...audit.fields].sort(),
          ['baggage', 'traceparent', 'tracestate'],
          path,
        );
        assert.deepEqual(
          Object.keys(audit.existing).sort(),
          sentryRunsFirst
            ? ['baggage', 'sentry-trace', ...(optIn ? ['traceparent'] : [])]
            : [],
          path,
        );
        assert.equal(audit.skipComposite, skipComposite, path);
        assert.equal(audit.skipTrace, Boolean(skipTrace), path);
        if (isXhr) {
          assert.deepEqual(audit.carrier, {}, path);
        } else {
          assert.deepEqual(audit.carrier, audit.existing, path);
        }
      }
    }
  }

  assert.equal(new Set(paths).size, 69);
  const echoPaths = proof.serverRequests
    .filter(({ path }) => path.startsWith('/echo/'))
    .map(({ path }) => path);
  assert.deepEqual(echoPaths, paths);
  for (const { method, path, peer } of proof.serverRequests) {
    assert.equal(peer, '127.0.0.1', path);
    assert.equal(method, 'GET', path);
    assert.ok(
      ['/', '/browser.mjs', '/favicon.ico'].includes(path) ||
        path.startsWith('/echo/'),
      path,
    );
  }
}

if (import.meta.main) {
  const proof = JSON.parse(
    await readFile(new URL('proof.json', import.meta.url), 'utf8'),
  );
  verify(proof);
  console.log(`PASS: verified saved proof from Chrome ${proof.chrome}`);
}
