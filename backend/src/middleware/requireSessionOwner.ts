// Copyright 2025 Amazon.com, Inc. or its affiliates.
// SPDX-License-Identifier: MIT-0

import { Request, Response, NextFunction } from 'express';
import { ResourceNotFoundException } from '@group-chat-ai/shared';
import { createLogger } from '../config/logger';
import { SessionService } from '../services/SessionService';
import { asString } from '../utils/requestParams';

const logger = createLogger();

/**
 * Marker set on the callback so the route-walk test can tell that a router
 * registered the ownership guard for its `:sessionId` parameter.
 */
export const SESSION_OWNER_GUARD = Symbol.for('group-chat-ai.sessionOwnerGuard');

/**
 * Builds the `router.param('sessionId', ...)` callback that enforces session
 * ownership. Registering it with router.param (not per route) means every
 * current and future route containing `:sessionId` on that router is guarded.
 *
 * A caller who does not own the session, an unknown id, and a session with no
 * recorded owner all receive the same 404, so ids cannot be probed. A request
 * with no verified identity is rejected with 401. Must run after authMiddleware.
 */
export function createSessionOwnerParam(sessionService: SessionService) {
  const guard = async (
    req: Request,
    res: Response,
    next: NextFunction,
    sessionIdParam: string
  ): Promise<void> => {
    try {
      if (!req.auth) {
        res.status(401).json({ error: 'Unauthorized', message: 'Not authenticated' });
        return;
      }

      const sessionId = asString(sessionIdParam);
      const session = await sessionService.getOwnedSession(sessionId, req.auth);
      if (!session) {
        logger.warn('Rejected session access: not found or not owned by caller', {
          authenticatedSub: req.auth.sub,
          path: req.baseUrl,
        });
        next(
          new ResourceNotFoundException(`Session with ID '${sessionId}' not found`, 'session', sessionId)
        );
        return;
      }

      next();
    } catch (error) {
      next(error);
    }
  };
  (guard as unknown as Record<symbol, boolean>)[SESSION_OWNER_GUARD] = true;
  return guard;
}
