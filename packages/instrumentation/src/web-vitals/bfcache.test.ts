/*
 * Copyright The OpenTelemetry Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { InMemoryLogRecordExporter } from '@opentelemetry/sdk-logs';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { enableForTest, setupTestLogExporter } from '#utils/test';
import { WebVitalsInstrumentation } from './instrumentation.ts';
import {
  ATTR_WEB_VITAL_NAME,
  ATTR_WEB_VITAL_NAVIGATION_TYPE,
  ATTR_WEB_VITAL_VALUE,
} from './semconv.ts';

// In its own file because web-vitals keeps the restore time in module state, so
// every later metric on the page would be reported as 'back-forward-cache'.
describe('WebVitalsInstrumentation bfcache restore', () => {
  let inMemoryExporter: InMemoryLogRecordExporter;
  let instrumentation: WebVitalsInstrumentation;

  beforeAll(() => {
    inMemoryExporter = setupTestLogExporter();
  });

  afterEach(() => {
    instrumentation?.disable();
    inMemoryExporter.reset();
  });

  it('should timestamp TTFB and paint metrics relative to the restore', async () => {
    instrumentation = new WebVitalsInstrumentation();
    enableForTest(instrumentation);
    // Let initial navigation callbacks finish before simulating a restore.
    await new Promise((resolve) => setTimeout(resolve, 100));
    inMemoryExporter.reset();
    const restore = new PageTransitionEvent('pageshow', { persisted: true });
    window.dispatchEvent(restore);

    for (const name of ['ttfb', 'fcp', 'lcp']) {
      const log = await vi.waitFor(() => {
        const found = inMemoryExporter
          .getFinishedLogRecords()
          .find((record) => record.attributes[ATTR_WEB_VITAL_NAME] === name);
        if (!found) {
          throw new Error(`${name} not captured`);
        }
        return found;
      });
      const timestampMs = log.hrTime[0] * 1000 + log.hrTime[1] / 1e6;
      const expected =
        performance.timeOrigin +
        restore.timeStamp +
        Number(log.attributes[ATTR_WEB_VITAL_VALUE]);
      expect(timestampMs).toBeCloseTo(expected, 2);
      expect(log.attributes[ATTR_WEB_VITAL_NAVIGATION_TYPE]).toBe(
        'back-forward-cache',
      );
    }
  });
});
