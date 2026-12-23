// Copyright 2025 Amazon.com, Inc. or its affiliates.
// SPDX-License-Identifier: MIT-0

import http from 'http';
import net from 'net';
import { AddressInfo } from 'net';
import { generateKeyPairSync, createSign, KeyObject } from 'crypto';
import WebSocket from 'ws';
import { WebSocketMessageType } from '@group-chat-ai/shared';
import { WebSocketServer } from '../../websocket/WebSocketServer';
import { WebSocketRateLimiter, WebSocketRateLimitConfig } from '../../websocket/rateLimiter';
import { SessionService } from '../../services/SessionService';
import { UserSessionStorage } from '../../services/UserSessionStorage';

// Real Cognito verification, no AUTH_DISABLED. The verifier is the genuine
// aws-jwt-verify CognitoJwtVerifier; the only test seam is that its JWKS cache
// is pre-loaded with a locally generated key, so no request ever leaves the
// process and signature, expiry, token_use and client_id checks all run for real.
const REGION = 'us-east-1';
const USER_POOL_ID = `${REGION}_TestPool1`;
const CLIENT_ID = 'test-client-id';
const ISSUER = `https://cognito-idp.${REGION}.amazonaws.com/${USER_POOL_ID}`;
const KID = 'test-key-1';

process.env.COGNITO_USER_POOL_ID = USER_POOL_ID;
process.env.COGNITO_CLIENT_ID = CLIENT_ID;
delete process.env.AUTH_DISABLED;

const signingKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
// A second key published under the SAME kid: tokens it signs must fail the
// signature check (and, sharing the kid, never trigger a JWKS refetch).
const impostorKey = generateKeyPairSync('rsa', { modulusLength: 2048 });

const testJwks = {
  keys: [{ ...signingKey.publicKey.export({ format: 'jwk' }), kid: KID, alg: 'RS256', use: 'sig' }],
};

jest.mock('aws-jwt-verify', () => {
  const actual = jest.requireActual('aws-jwt-verify');
  return {
    ...actual,
    CognitoJwtVerifier: {
      create: (...args: unknown[]) => {
        const verifier = actual.CognitoJwtVerifier.create(...args);
        verifier.cacheJwks(testJwks);
        return verifier;
      },
    },
  };
});

const b64url = (input: string) => Buffer.from(input, 'utf8').toString('base64url');

function makeToken(
  claims: Record<string, unknown> = {},
  key: KeyObject = signingKey.privateKey
): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', kid: KID, typ: 'JWT' }));
  const payload = b64url(
    JSON.stringify({
      sub: 'user-123',
      iss: ISSUER,
      client_id: CLIENT_ID,
      token_use: 'access',
      username: 'alice',
      iat: now,
      exp: now + 3600,
      ...claims,
    })
  );
  const signature = createSign('RSA-SHA256').update(`${header}.${payload}`).sign(key, 'base64url');
  return `${header}.${payload}.${signature}`;
}

const testConfig = (
  overrides: Partial<WebSocketRateLimitConfig> = {}
): WebSocketRateLimitConfig => ({
  message: { max: 100, windowMs: 60_000, burst: 100 },
  userMessage: { max: 100, windowMs: 60_000, burst: 100 },
  frame: { max: 1000, windowMs: 60_000, burst: 1000 },
  maxViolations: 3,
  maxConnectionsPerUser: 5,
  handshake: { max: 100, windowMs: 60_000, maxKeys: 1000 },
  ...overrides,
});

interface HandshakeResult {
  /** Raw HTTP status line the server wrote for the upgrade response. */
  statusLine: string;
  headers: string;
}

describe('WebSocket handshake authentication', () => {
  let httpServer: http.Server;
  let wsServer: WebSocketServer;
  let port: number;
  const openSockets: WebSocket[] = [];

  // Active sessions, keyed by id, with their owning userId (undefined = legacy).
  const activeSessions: Record<string, { sessionId: string; userId?: string }> = {};
  // Sessions only present in persistent storage.
  const storedSessions: Record<string, { sessionId: string; userId?: string }> = {};
  let restoreSession: jest.Mock;

  const start = async (config: WebSocketRateLimitConfig = testConfig()) => {
    for (const k of Object.keys(activeSessions)) delete activeSessions[k];
    for (const k of Object.keys(storedSessions)) delete storedSessions[k];
    activeSessions['session-1'] = { sessionId: 'session-1', userId: 'user-123' };
    activeSessions['session-2'] = { sessionId: 'session-2', userId: 'user-456' };
    activeSessions['session-legacy'] = { sessionId: 'session-legacy' };
    restoreSession = jest.fn();
    const sessionService = {
      getSession: jest.fn(async (sessionId: string) => activeSessions[sessionId] ?? null),
      restoreSession,
      processMessageStreaming: jest.fn(),
      handleAudioAcknowledgment: jest.fn(),
    } as unknown as SessionService;
    const userSessionStorage = {
      findSessionBySessionId: jest.fn(async (sessionId: string) => storedSessions[sessionId] ?? null),
    } as unknown as UserSessionStorage;

    const limiter = new WebSocketRateLimiter(config, Date.now, { pruneIntervalMs: 0 });
    httpServer = http.createServer();
    wsServer = new WebSocketServer(httpServer, sessionService, userSessionStorage, limiter);
    // Loopback only: the test server must not be reachable from other hosts.
    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve));
    port = (httpServer.address() as AddressInfo).port;
  };

  /**
   * Send a raw upgrade request and capture the response head exactly as
   * written, the way a load balancer sees it. This is what proves the status
   * line is valid HTTP rather than a WebSocket close code.
   */
  const rawHandshake = (path: string, token?: string) =>
    new Promise<HandshakeResult>((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write(
          `GET ${path} HTTP/1.1\r\n` +
            `Host: 127.0.0.1:${port}\r\n` +
            'Upgrade: websocket\r\n' +
            'Connection: Upgrade\r\n' +
            'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
            'Sec-WebSocket-Version: 13\r\n' +
            (token === undefined ? '' : `Sec-WebSocket-Protocol: groupchat.v1, bearer.${token}\r\n`) +
            '\r\n'
        );
      });
      let data = '';
      socket.on('data', chunk => {
        data += chunk.toString();
        const end = data.indexOf('\r\n\r\n');
        if (end !== -1) {
          socket.destroy();
          const [statusLine, ...headerLines] = data.slice(0, end).split('\r\n');
          resolve({ statusLine, headers: headerLines.join('\n') });
        }
      });
      socket.on('error', reject);
    });

  /** Connect with the ws client and resolve once connection_established arrives. */
  const connect = (token: string, sessionId = 'session-1') =>
    new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/sessions/${sessionId}`, ['groupchat.v1', `bearer.${token}`]);
      openSockets.push(ws);
      ws.on('message', raw => {
        if (JSON.parse(raw.toString()).type === WebSocketMessageType.CONNECTION_ESTABLISHED) {
          resolve(ws);
        }
      });
      ws.on('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
      ws.on('error', reject);
    });

  afterEach(async () => {
    for (const ws of openSockets.splice(0)) {
      ws.terminate();
    }
    wsServer.shutdown();
    await new Promise<void>(resolve => httpServer.close(() => resolve()));
  });

  const expectUnauthorized = (result: HandshakeResult) => {
    expect(result.statusLine).toBe('HTTP/1.1 401 Unauthorized');
    expect(result.headers).toMatch(/^WWW-Authenticate: Bearer$/m);
  };

  it('rejects a handshake with no token with 401', async () => {
    await start();
    expectUnauthorized(await rawHandshake('/ws/sessions/session-1'));
  });

  it('rejects an empty token with 401', async () => {
    await start();
    expectUnauthorized(await rawHandshake('/ws/sessions/session-1', ''));
  });

  it('rejects a malformed token with 401', async () => {
    await start();
    expectUnauthorized(await rawHandshake('/ws/sessions/session-1', 'not-a-jwt'));
    expectUnauthorized(await rawHandshake('/ws/sessions/session-1', 'a.b.c'));
  });

  it('rejects an expired token with 401', async () => {
    await start();
    const now = Math.floor(Date.now() / 1000);
    const expired = makeToken({ iat: now - 7200, exp: now - 3600 });
    expectUnauthorized(await rawHandshake('/ws/sessions/session-1', expired));
  });

  it('rejects a token with a bad signature with 401', async () => {
    await start();
    const forged = makeToken({}, impostorKey.privateKey);
    expectUnauthorized(await rawHandshake('/ws/sessions/session-1', forged));
  });

  it('rejects an ID token or a token for another client with 401', async () => {
    await start();
    const idToken = makeToken({ token_use: 'id' });
    const otherClient = makeToken({ client_id: 'some-other-client' });
    expectUnauthorized(await rawHandshake('/ws/sessions/session-1', idToken));
    expectUnauthorized(await rawHandshake('/ws/sessions/session-1', otherClient));
  });

  it('rejects a bad session path with 400, not a WebSocket close code', async () => {
    await start();
    const result = await rawHandshake('/ws/not-a-session', makeToken());
    expect(result.statusLine).toBe('HTTP/1.1 400 Bad Request');
  });

  it('connects with a valid access token in Sec-WebSocket-Protocol and echoes only the subprotocol', async () => {
    await start();
    const token = makeToken();
    const ws = await connect(token);
    expect(ws.readyState).toBe(WebSocket.OPEN);
    expect(ws.protocol).toBe('groupchat.v1');
    expect(ws.protocol).not.toContain(token);
    const ws2 = await connect(makeToken({ sub: 'user-456' }), 'session-2');
    expect(ws2.readyState).toBe(WebSocket.OPEN);
  });

  it('rejects a token in the query string, even a valid one', async () => {
    await start();
    const token = makeToken();
    expectUnauthorized(await rawHandshake(`/ws/sessions/session-1?token=${token}`));
    expectUnauthorized(await rawHandshake(`/ws/sessions/session-1?access_token=${token}`));
    expectUnauthorized(await rawHandshake(`/ws/sessions/session-1?token=${token}`, token));
  });

  it('rejects a protocol header that carries no bearer entry', async () => {
    await start();
    const result = await new Promise<HandshakeResult>((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write(
          'GET /ws/sessions/session-1 HTTP/1.1\r\n' +
            `Host: 127.0.0.1:${port}\r\n` +
            'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
            'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
            'Sec-WebSocket-Version: 13\r\n' +
            'Sec-WebSocket-Protocol: groupchat.v1\r\n\r\n'
        );
      });
      let data = '';
      socket.on('data', chunk => {
        data += chunk.toString();
        const end = data.indexOf('\r\n\r\n');
        if (end !== -1) {
          socket.destroy();
          const [statusLine, ...headerLines] = data.slice(0, end).split('\r\n');
          resolve({ statusLine, headers: headerLines.join('\n') });
        }
      });
      socket.on('error', reject);
    });
    expectUnauthorized(result);
  });

  it('keeps the per-IP handshake limit ahead of token verification', async () => {
    await start(testConfig({ handshake: { max: 2, windowMs: 60_000, maxKeys: 1000 } }));
    expectUnauthorized(await rawHandshake('/ws/sessions/session-1', 'bad'));
    expectUnauthorized(await rawHandshake('/ws/sessions/session-1', 'bad'));
    const limited = await rawHandshake('/ws/sessions/session-1', makeToken());
    expect(limited.statusLine).toBe('HTTP/1.1 429 Too Many Requests');
    expect(limited.headers).toMatch(/^Retry-After: \d+$/m);
  });

  describe('session ownership', () => {
    /** Connect and resolve with the close code the server sent (never established). */
    const connectExpectClose = (token: string, sessionId: string) =>
      new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/sessions/${sessionId}`, ['groupchat.v1', `bearer.${token}`]);
        openSockets.push(ws);
        ws.on('message', raw => {
          if (JSON.parse(raw.toString()).type === WebSocketMessageType.CONNECTION_ESTABLISHED) {
            reject(new Error('connection was established'));
          }
        });
        ws.on('close', code => resolve(code));
        ws.on('error', reject);
      });

    it('closes a non-owner with 1008 and leaves the owner\'s socket open', async () => {
      await start();
      const owner = await connect(makeToken({ sub: 'user-123' }));
      let ownerClosed = false;
      owner.on('close', () => {
        ownerClosed = true;
      });

      const code = await connectExpectClose(makeToken({ sub: 'user-456' }), 'session-1');
      await new Promise(r => setTimeout(r, 100));

      expect(code).toBe(1008);
      expect(ownerClosed).toBe(false);
      expect(owner.readyState).toBe(WebSocket.OPEN);
    });

    it('closes with 1008 for an unknown session id', async () => {
      await start();
      const code = await connectExpectClose(makeToken(), 'session-missing');
      expect(code).toBe(1008);
    });

    it('denies a legacy session that has no userId', async () => {
      await start();
      const code = await connectExpectClose(makeToken(), 'session-legacy');
      expect(code).toBe(1008);
    });

    it('does not restore a stored session for a non-owner, and restores it for the owner', async () => {
      await start();
      storedSessions['session-stored'] = { sessionId: 'session-stored', userId: 'user-123' };

      const code = await connectExpectClose(makeToken({ sub: 'user-456' }), 'session-stored');
      expect(code).toBe(1008);
      expect(restoreSession).not.toHaveBeenCalled();

      await connect(makeToken({ sub: 'user-123' }), 'session-stored');
      expect(restoreSession).toHaveBeenCalledTimes(1);
    });

    it('denies a stored session with no userId without restoring it', async () => {
      await start();
      storedSessions['session-stored-legacy'] = { sessionId: 'session-stored-legacy' };
      const code = await connectExpectClose(makeToken(), 'session-stored-legacy');
      expect(code).toBe(1008);
      expect(restoreSession).not.toHaveBeenCalled();
    });
  });
});
