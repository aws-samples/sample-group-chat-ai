// Copyright 2025 Amazon.com, Inc. or its affiliates.
// SPDX-License-Identifier: MIT-0

import { Express } from 'express';
import rateLimit from 'express-rate-limit';
import { authMiddleware } from './middleware/auth';
import { createSessionRoutes } from './controllers/sessionController';
import { createUserSessionRoutes } from './controllers/userSessionController';
import { personaRoutes } from './controllers/personaController';
import { createVoiceRoutes } from './controllers/voiceRoutes';
import { createFileRoutes } from './controllers/fileController';
import { SessionService } from './services/SessionService';
import { UserSessionStorage } from './services/UserSessionStorage';

/**
 * Mounts every authenticated /api router. Kept separate from index.ts (which
 * starts the server on import) so tests can build the same route table.
 */
export function mountApiRoutes(
  app: Express,
  sessionService: SessionService,
  userSessionStorage: UserSessionStorage
): void {
  // All /api routes below require a verified Cognito access token. authMiddleware
  // is fail-closed: without a valid token (or an explicit local-dev AUTH_DISABLED
  // opt-out) requests are rejected before reaching any controller.
  //
  // Rate limiting runs AHEAD of auth so the token-verification work (and the
  // per-user session routes behind it) cannot be driven in an unbounded loop by a
  // single client (CWE-770). Window/ceiling are conservative defaults, overridable
  // via env for load testing. The limiter is keyed by client IP; behind the ALB +
  // CloudFront, Express `trust proxy` must be set for the real client IP (see note).
  const apiRateLimiter = rateLimit({
    windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000, // 15 min
    limit: Number(process.env.RATE_LIMIT_MAX) || 300, // requests per window per IP
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too Many Requests', message: 'Rate limit exceeded. Try again later.' },
  });

  app.use('/api', apiRateLimiter);
  app.use('/api', authMiddleware);

  app.use('/api/sessions', createSessionRoutes(sessionService));
  app.use('/api/sessions', createFileRoutes(sessionService));
  app.use('/api/user-sessions', createUserSessionRoutes(userSessionStorage, sessionService));
  app.use('/api/personas', personaRoutes);
  app.use('/api/voices', createVoiceRoutes(sessionService));
}
