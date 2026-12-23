// Copyright 2025 Amazon.com, Inc. or its affiliates.
// SPDX-License-Identifier: MIT-0

import http from 'http';
import { AddressInfo } from 'net';
import WebSocket from 'ws';
import { WebSocketMessageType } from '@group-chat-ai/shared';
import { WebSocketServer } from '../../websocket/WebSocketServer';
import { WebSocketRateLimiter } from '../../websocket/rateLimiter';
import { SessionService } from '../../services/SessionService';
import { UserSessionStorage } from '../../services/UserSessionStorage';

// Local development: with AUTH_DISABLED the WebSocket identity must follow the
// same rule as the REST middleware (x-dev-user-id header, else local-dev-user),
// so the creator of a session can open its socket and nobody else can.
process.env.AUTH_DISABLED = 'true';

describe('WebSocket ownership with AUTH_DISABLED', () => {
  let httpServer: http.Server;
  let wsServer: WebSocketServer;
  let port: number;
  const openSockets: WebSocket[] = [];

  beforeAll(async () => {
    const sessions: Record<string, { sessionId: string; userId: string }> = {
      'dev-a-session': { sessionId: 'dev-a-session', userId: 'dev-a' },
      'default-session': { sessionId: 'default-session', userId: 'local-dev-user' },
    };
    const sessionService = {
      getSession: jest.fn(async (id: string) => sessions[id] ?? null),
      restoreSession: jest.fn(),
    } as unknown as SessionService;
    const storage = { findSessionBySessionId: jest.fn(async () => null) } as unknown as UserSessionStorage;
    const limiter = new WebSocketRateLimiter(
      {
        message: { max: 100, windowMs: 60_000, burst: 100 },
        userMessage: { max: 100, windowMs: 60_000, burst: 100 },
        frame: { max: 1000, windowMs: 60_000, burst: 1000 },
        maxViolations: 3,
        maxConnectionsPerUser: 5,
        handshake: { max: 100, windowMs: 60_000, maxKeys: 1000 },
      },
      Date.now,
      { pruneIntervalMs: 0 }
    );
    httpServer = http.createServer();
    wsServer = new WebSocketServer(httpServer, sessionService, storage, limiter);
    // Loopback only.
    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve));
    port = (httpServer.address() as AddressInfo).port;
  });

  afterAll(async () => {
    for (const ws of openSockets) ws.terminate();
    wsServer.shutdown();
    await new Promise<void>(resolve => httpServer.close(() => resolve()));
  });

  /** Resolves 'open' once connection_established arrives, or the close code. */
  const attempt = (sessionId: string, headers: Record<string, string>, token?: string, query = '') =>
    new Promise<'open' | number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/sessions/${sessionId}${query}`, token ? ['groupchat.v1', `bearer.${token}`] : [], { headers });
      openSockets.push(ws);
      ws.on('message', raw => {
        if (JSON.parse(raw.toString()).type === WebSocketMessageType.CONNECTION_ESTABLISHED) {
          resolve('open');
        }
      });
      ws.on('close', code => resolve(code));
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.on('error', reject);
    });

  it('lets the creator (x-dev-user-id) connect', async () => {
    expect(await attempt('dev-a-session', { 'x-dev-user-id': 'dev-a' })).toBe('open');
  });

  it('denies a different dev user with 1008', async () => {
    expect(await attempt('dev-a-session', { 'x-dev-user-id': 'dev-b' })).toBe(1008);
  });

  it('uses local-dev-user when no header is sent, whatever the token string is', async () => {
    expect(await attempt('default-session', {}, 'anything')).toBe('open');
    expect(await attempt('dev-a-session', {}, 'dev-a')).toBe(1008);
  });

  it('rejects a token in the URL even with auth disabled', async () => {
    expect(await attempt('default-session', {}, undefined, '?token=anything')).toBe(401);
  });
});
