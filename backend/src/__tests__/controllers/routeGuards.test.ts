// Copyright 2025 Amazon.com, Inc. or its affiliates.
// SPDX-License-Identifier: MIT-0

// Collaborators that are never called here (no request is sent); mocked only so
// importing the route table does not load their AWS/ESM dependencies.
jest.mock('../../services/FileStorageService', () => ({ FileStorageService: jest.fn() }));
jest.mock('../../services/ImageService', () => ({ ImageService: jest.fn() }));

import express from 'express';
import { mountApiRoutes } from '../../routes';
import { SessionService } from '../../services/SessionService';
import { UserSessionStorage } from '../../services/UserSessionStorage';
import { SESSION_OWNER_GUARD } from '../../middleware/requireSessionOwner';

interface RouterLike {
  stack: Array<{ route?: { path: string }; handle?: RouterLike; name?: string }>;
  params?: Record<string, Array<Record<symbol, boolean>>>;
}

/**
 * Walks the route table exactly as the app mounts it (routes.ts is the same
 * function index.ts calls), so a new router, or a new :sessionId route, that
 * skips the ownership guard fails here.
 */
describe('every mounted :sessionId route is ownership-guarded', () => {
  const userSessionStorage = new UserSessionStorage();
  const app = express();
  mountApiRoutes(app, new SessionService(userSessionStorage), userSessionStorage);

  const routers = (app.router as unknown as RouterLike).stack
    .filter(layer => layer.name === 'router' && layer.handle?.stack)
    .map(layer => layer.handle as RouterLike);

  const withSessionId = routers.filter(r => r.stack.some(l => l.route?.path.includes(':sessionId')));

  it('finds the session, file, voice and user-session routers', () => {
    expect(withSessionId.length).toBeGreaterThanOrEqual(4);
  });

  it.each(withSessionId.map((r, i) => [i, r] as const))('router #%i', (_i, router) => {
    const guarded = (router.params?.sessionId ?? []).some(fn => fn[SESSION_OWNER_GUARD] === true);
    if (guarded) {
      return;
    }
    // /api/user-sessions is the one router allowed to skip it: every route is
    // under /:userId, which requireSelf checks against the caller's identity.
    const sessionRoutes = router.stack.filter(l => l.route?.path.includes(':sessionId'));
    for (const l of sessionRoutes) {
      expect(l.route?.path).toMatch(/^\/:userId\//);
    }
    expect(router.stack.some(l => l.name === 'requireSelf')).toBe(true);
  });
});
