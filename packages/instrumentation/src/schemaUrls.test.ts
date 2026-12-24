/*
 * Copyright The OpenTelemetry Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Instrumentation } from '@opentelemetry/browser-api';
import { LoggerProvider } from '@opentelemetry/sdk-logs';
import { TracerProvider } from '@opentelemetry/sdk-trace';
import { describe, expect, it, vi } from 'vitest';
import { enableForTest } from '#utils/test';
import { ConsoleInstrumentation } from './console/index.ts';
import { DocumentLoadInstrumentation } from './document-load/index.ts';
import { ElementTimingInstrumentation } from './element-timing/index.ts';
import { ErrorsInstrumentation } from './errors/index.ts';
import { FetchInstrumentation } from './fetch/index.ts';
import { LongAnimationFrameInstrumentation } from './long-animation-frame/index.ts';
import { NavigationInstrumentation } from './navigation/index.ts';
import { NavigationTimingInstrumentation } from './navigation-timing/index.ts';
import { ResourceTimingInstrumentation } from './resource-timing/index.ts';
import { CLIENT_SIDE_SCHEMA_URL, CORE_SCHEMA_URL } from './schemaUrls.ts';
import { UserActionInstrumentation } from './user-action/index.ts';
import { WebVitalsInstrumentation } from './web-vitals/index.ts';
import { XhrInstrumentation } from './xhr/index.ts';

describe('schema URLs', () => {
  const cases: [new () => Instrumentation, string | undefined][] = [
    [ConsoleInstrumentation, CLIENT_SIDE_SCHEMA_URL],
    [NavigationInstrumentation, CLIENT_SIDE_SCHEMA_URL],
    [NavigationTimingInstrumentation, CLIENT_SIDE_SCHEMA_URL],
    [ResourceTimingInstrumentation, CLIENT_SIDE_SCHEMA_URL],
    [WebVitalsInstrumentation, CLIENT_SIDE_SCHEMA_URL],
    [ErrorsInstrumentation, CORE_SCHEMA_URL],
    [FetchInstrumentation, CORE_SCHEMA_URL],
    [XhrInstrumentation, CORE_SCHEMA_URL],
    // No registry defines these events and spans yet.
    [DocumentLoadInstrumentation, undefined],
    [ElementTimingInstrumentation, undefined],
    [LongAnimationFrameInstrumentation, undefined],
    [UserActionInstrumentation, undefined],
  ];

  it.each(cases)('%o has schema URL %s', (InstrumentationClass, schemaUrl) => {
    const tracerProvider = new TracerProvider();
    const loggerProvider = new LoggerProvider();
    const getTracer = vi.spyOn(tracerProvider, 'getTracer');
    const getLogger = vi.spyOn(loggerProvider, 'getLogger');
    const instrumentation = new InstrumentationClass();

    enableForTest(instrumentation, { tracerProvider, loggerProvider });

    const scope = [
      instrumentation.instrumentationName,
      expect.any(String),
      { schemaUrl },
    ];
    expect(getTracer.mock.calls).toEqual([scope]);
    expect(getLogger.mock.calls).toEqual([scope]);
  });
});
