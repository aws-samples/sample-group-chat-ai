// Copyright 2025 Amazon.com, Inc. or its affiliates.
// SPDX-License-Identifier: MIT-0

import { Session, SessionStatus } from '@group-chat-ai/shared';

const mockWarn = jest.fn();
jest.mock('../../config/logger', () => ({
  createLogger: () => ({ info: jest.fn(), warn: mockWarn, error: jest.fn(), debug: jest.fn() }),
}));

import { SessionService } from '../../services/SessionService';
import { sessionBelongsTo } from '../../middleware/auth';

const makeSession = (sessionId: string, userId?: string): Session =>
  ({
    sessionId,
    userId,
    status: SessionStatus.ACTIVE,
    lastActivity: Date.now(),
    conversationHistory: [],
    activePersonas: [],
    personaContexts: {},
  }) as unknown as Session;

describe('sessionBelongsTo', () => {
  it('matches on sub or email', () => {
    expect(sessionBelongsTo({ userId: 'sub-1' }, { sub: 'sub-1' })).toBe(true);
    expect(sessionBelongsTo({ userId: 'a@example.com' }, { sub: 'sub-1', email: 'a@example.com' })).toBe(true);
  });

  it('fails closed on a mismatch, a missing owner, no session or no identity', () => {
    expect(sessionBelongsTo({ userId: 'sub-1' }, { sub: 'sub-2' })).toBe(false);
    expect(sessionBelongsTo({ userId: '' }, { sub: '' })).toBe(false);
    expect(sessionBelongsTo({}, { sub: 'sub-1' })).toBe(false);
    expect(sessionBelongsTo(null, { sub: 'sub-1' })).toBe(false);
    expect(sessionBelongsTo({ userId: 'sub-1' }, undefined)).toBe(false);
  });
});

describe('SessionService.getOwnedSession', () => {
  let service: SessionService;

  beforeEach(() => {
    mockWarn.mockClear();
    service = new SessionService();
    const sessions = (service as unknown as { sessions: Map<string, Session> }).sessions;
    sessions.set('s-owned', makeSession('s-owned', 'sub-1'));
    sessions.set('s-legacy', makeSession('s-legacy', undefined));
  });

  it('returns the session to its owner', async () => {
    expect((await service.getOwnedSession('s-owned', { sub: 'sub-1' }))?.sessionId).toBe('s-owned');
  });

  it('returns null for another user, an unknown id, an ownerless session and no identity', async () => {
    expect(await service.getOwnedSession('s-owned', { sub: 'sub-2' })).toBeNull();
    expect(await service.getOwnedSession('nope', { sub: 'sub-1' })).toBeNull();
    expect(await service.getOwnedSession('s-legacy', { sub: 'sub-1' })).toBeNull();
    expect(await service.getOwnedSession('s-owned', undefined)).toBeNull();
  });

  it('does not log other sessions\' ids when a lookup misses', async () => {
    await expect(service.getSessionDocuments('nope')).rejects.toBeDefined();
    expect(mockWarn).toHaveBeenCalled();
    for (const call of mockWarn.mock.calls) {
      expect(JSON.stringify(call)).not.toContain('availableSessionIds');
      expect(JSON.stringify(call)).not.toContain('s-owned');
    }
  });
});
