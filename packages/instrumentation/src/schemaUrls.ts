/*
 * Copyright The OpenTelemetry Authors
 * SPDX-License-Identifier: Apache-2.0
 */

/*
 * The schema URLs of the semantic conventions this package follows. An
 * instrumentation passes one to its base class only when that registry version
 * defines the events or spans it emits, so check them before changing a version.
 */

/**
 * The client-side conventions, which define the console, navigation, timing and
 * web vital events.
 * @see https://github.com/open-telemetry/semantic-conventions-client-side/tree/v0.2.0-dev
 */
export const CLIENT_SIDE_SCHEMA_URL =
  'https://opentelemetry.io/schemas/client-side-dev/0.2.0-dev';

/**
 * The core conventions, which define HTTP client spans and the `exception`
 * event.
 * @see https://github.com/open-telemetry/semantic-conventions/tree/v1.45.0
 */
export const CORE_SCHEMA_URL = 'https://opentelemetry.io/schemas/1.45.0';
