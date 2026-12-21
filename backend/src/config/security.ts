// Copyright 2025 Amazon.com, Inc. or its affiliates.
// SPDX-License-Identifier: MIT-0

import type { CorsOptions } from 'cors';

type Env = Record<string, string | undefined>;

/** Hosts the server may bind to while authentication is disabled. */
export function isLoopbackHost(host: string | undefined): boolean {
  const h = (host ?? '').trim().toLowerCase();
  return h === 'localhost' || h === '::1' || h === '[::1]' || /^127(\.\d{1,3}){3}$/.test(h);
}

/**
 * Fail closed: AUTH_DISABLED=true is a local-development switch. It is refused
 * in production and on any bind address that is not loopback, so a deployed or
 * network-reachable server can never start (or serve a request) without auth.
 * HOST defaults to 127.0.0.1, matching the listener in index.ts.
 */
export function assertAuthConfig(env: Env = process.env): void {
  if (env.AUTH_DISABLED !== 'true') {
    return;
  }
  if (env.NODE_ENV === 'production') {
    throw new Error(
      'AUTH_DISABLED=true is not permitted when NODE_ENV=production. ' +
        'Authentication cannot be turned off in production.'
    );
  }
  const host = env.HOST || '127.0.0.1';
  if (!isLoopbackHost(host)) {
    throw new Error(
      `AUTH_DISABLED=true is only permitted when HOST is a loopback address (127.0.0.1, ::1, localhost); got HOST=${host}. ` +
        'Unset AUTH_DISABLED or bind to 127.0.0.1.'
    );
  }
}

/** Origins a browser page may call the API from, from CORS_ORIGIN (comma separated). */
export function getAllowedOrigins(env: Env = process.env): string[] {
  const origins = (env.CORS_ORIGIN ?? '')
    .split(',')
    .map(o => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (origins.includes('*')) {
    throw new Error('CORS_ORIGIN must list explicit origins; "*" is not allowed because credentials are enabled.');
  }
  return origins;
}

/**
 * CORS with an explicit allowlist. Requests with no Origin header (same-origin
 * through CloudFront, curl, health checks) are unaffected; a browser page on any
 * other origin gets no CORS headers and is blocked by the browser.
 */
export function buildCorsOptions(env: Env = process.env): CorsOptions {
  const allowed = new Set(getAllowedOrigins(env));
  return {
    credentials: true,
    origin: (origin, callback) => {
      callback(null, !origin || allowed.has(origin));
    },
  };
}

/**
 * Swagger UI and the OpenAPI document are unauthenticated, so they are served
 * only on a loopback bind or when ENABLE_API_DOCS=true is set explicitly.
 */
export function shouldServeApiDocs(env: Env = process.env): boolean {
  return env.ENABLE_API_DOCS === 'true' || isLoopbackHost(env.HOST || '127.0.0.1');
}

/** Request path without the query string, which can carry tokens or user text. */
export function pathOnly(url: string | undefined): string {
  return (url ?? '').split('?')[0];
}
