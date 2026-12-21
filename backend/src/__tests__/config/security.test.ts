// Copyright 2025 Amazon.com, Inc. or its affiliates.
// SPDX-License-Identifier: MIT-0

import http from 'http';
import express from 'express';
import cors from 'cors';
import request from 'supertest';
import {
  assertAuthConfig,
  buildCorsOptions,
  getAllowedOrigins,
  isLoopbackHost,
  pathOnly,
  shouldServeApiDocs,
} from '../../config/security';
import { authMiddleware } from '../../middleware/auth';

describe('isLoopbackHost', () => {
  it.each(['127.0.0.1', '127.1.2.3', 'localhost', '::1', '[::1]', 'LOCALHOST'])('accepts %s', host => {
    expect(isLoopbackHost(host)).toBe(true);
  });
  it.each(['0.0.0.0', '::', '10.0.0.5', '192.168.1.1', 'example.com', '', undefined])('rejects %s', host => {
    expect(isLoopbackHost(host as string | undefined)).toBe(false);
  });
});

describe('assertAuthConfig (GC-5)', () => {
  it('allows auth enabled on any host', () => {
    expect(() => assertAuthConfig({ HOST: '0.0.0.0' })).not.toThrow();
    expect(() => assertAuthConfig({ AUTH_DISABLED: 'false', HOST: '0.0.0.0' })).not.toThrow();
  });

  it('allows disabled auth on loopback and when HOST is unset (defaults to 127.0.0.1)', () => {
    expect(() => assertAuthConfig({ AUTH_DISABLED: 'true', HOST: '127.0.0.1', NODE_ENV: 'dev' })).not.toThrow();
    expect(() => assertAuthConfig({ AUTH_DISABLED: 'true', HOST: 'localhost' })).not.toThrow();
    expect(() => assertAuthConfig({ AUTH_DISABLED: 'true' })).not.toThrow();
  });

  it.each(['0.0.0.0', '::', '10.1.2.3', 'myhost.example.com'])('refuses disabled auth on HOST=%s', host => {
    expect(() => assertAuthConfig({ AUTH_DISABLED: 'true', HOST: host, NODE_ENV: 'dev' })).toThrow(/loopback/);
  });

  it('refuses disabled auth in production even on loopback', () => {
    expect(() => assertAuthConfig({ AUTH_DISABLED: 'true', HOST: '127.0.0.1', NODE_ENV: 'production' })).toThrow(
      /production/
    );
  });

  it('the auth middleware rejects instead of trusting x-dev-user-id on a non-loopback host', async () => {
    const saved = { ...process.env };
    process.env.AUTH_DISABLED = 'true';
    process.env.HOST = '0.0.0.0';
    process.env.NODE_ENV = 'dev';
    try {
      const req = { get: () => 'attacker' } as never;
      const next = jest.fn();
      await expect(authMiddleware(req, {} as never, next)).rejects.toThrow(/loopback/);
      expect(next).not.toHaveBeenCalled();
    } finally {
      process.env = saved;
    }
  });
});

describe('CORS allowlist (GC-6)', () => {
  it('rejects a wildcard origin', () => {
    expect(() => getAllowedOrigins({ CORS_ORIGIN: '*' })).toThrow(/explicit origins/);
    expect(() => getAllowedOrigins({ CORS_ORIGIN: 'https://a.example, *' })).toThrow();
  });

  it('parses a comma separated list and trims trailing slashes', () => {
    expect(getAllowedOrigins({ CORS_ORIGIN: 'https://a.example/, http://localhost:5173' })).toEqual([
      'https://a.example',
      'http://localhost:5173',
    ]);
    expect(getAllowedOrigins({})).toEqual([]);
  });

  describe('over HTTP on 127.0.0.1', () => {
    let server: http.Server;

    beforeAll(done => {
      const app = express();
      app.use(cors(buildCorsOptions({ CORS_ORIGIN: 'https://app.example' })));
      app.get('/ping', (_req, res) => {
        res.json({ ok: true });
      });
      server = http.createServer(app).listen(0, '127.0.0.1', done);
    });

    afterAll(done => {
      server.close(() => done());
    });

    it('allows a configured origin with credentials', async () => {
      const res = await request(server).get('/ping').set('Origin', 'https://app.example');
      expect(res.headers['access-control-allow-origin']).toBe('https://app.example');
      expect(res.headers['access-control-allow-credentials']).toBe('true');
    });

    it('sends no CORS headers to another origin', async () => {
      const res = await request(server).get('/ping').set('Origin', 'https://evil.example');
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
      expect(res.headers['access-control-allow-credentials']).toBeUndefined();
    });

    it('never answers with a wildcard', async () => {
      const res = await request(server).get('/ping').set('Origin', 'https://evil.example');
      expect(res.headers['access-control-allow-origin']).not.toBe('*');
    });

    it('does not approve a preflight from another origin', async () => {
      const res = await request(server)
        .options('/ping')
        .set('Origin', 'https://evil.example')
        .set('Access-Control-Request-Method', 'POST');
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('still serves requests without an Origin header', async () => {
      const res = await request(server).get('/ping');
      expect(res.status).toBe(200);
    });
  });
});

describe('API docs exposure (GC-9)', () => {
  it('is served on loopback and when HOST is unset', () => {
    expect(shouldServeApiDocs({ HOST: '127.0.0.1' })).toBe(true);
    expect(shouldServeApiDocs({})).toBe(true);
  });
  it('is off on a deployed bind unless explicitly enabled', () => {
    expect(shouldServeApiDocs({ HOST: '0.0.0.0', NODE_ENV: 'dev' })).toBe(false);
    expect(shouldServeApiDocs({ HOST: '0.0.0.0', NODE_ENV: 'prod' })).toBe(false);
    expect(shouldServeApiDocs({ HOST: '0.0.0.0', ENABLE_API_DOCS: 'true' })).toBe(true);
  });
});

describe('pathOnly', () => {
  it('drops the query string', () => {
    expect(pathOnly('/ws/abc?token=secret&x=1')).toBe('/ws/abc');
    expect(pathOnly('/api/x')).toBe('/api/x');
    expect(pathOnly(undefined)).toBe('');
  });
});
