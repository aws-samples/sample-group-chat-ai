// Copyright 2025 Amazon.com, Inc. or its affiliates.
// SPDX-License-Identifier: MIT-0

import request from 'supertest';
import express, { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { Session, SessionStatus, ValidationException, FileProcessingStatus } from '@group-chat-ai/shared';

// Heavy collaborators are replaced so the tests can prove they are never
// reached for a caller who does not own the session.
const mockStorage = {
  generateUploadUrl: jest.fn(),
  getFileMetadata: jest.fn(),
  fileExists: jest.fn(),
  verifyUploadedObject: jest.fn(),
  updateFileStatus: jest.fn(),
  downloadFile: jest.fn(),
  saveFileMetadata: jest.fn(),
  listSessionFiles: jest.fn(),
  getPersonaFiles: jest.fn(),
  deleteFile: jest.fn(),
  deleteFileMetadata: jest.fn(),
  updateFileAssociations: jest.fn(),
};
const mockProcessing = { processFile: jest.fn() };
const mockContext = { canAddFileContext: jest.fn(), updateSessionFileContext: jest.fn() };
const mockImage = {
  initiateImageUpload: jest.fn(),
  uploadImageChunk: jest.fn(),
  completeImageUpload: jest.fn(),
  getImageAttachment: jest.fn(),
};

jest.mock('../../services/FileStorageService', () => ({
  FileStorageService: jest.fn().mockImplementation(() => mockStorage),
}));
jest.mock('../../services/FileProcessingService', () => ({
  FileProcessingService: Object.assign(jest.fn().mockImplementation(() => mockProcessing), {
    isFileTypeSupported: jest.fn(() => true),
    getSupportedMimeTypes: jest.fn(() => ['text/plain']),
  }),
}));
jest.mock('../../services/ContextManagementService', () => ({
  ContextManagementService: jest.fn().mockImplementation(() => mockContext),
}));
jest.mock('../../services/ImageService', () => ({
  ImageService: jest.fn().mockImplementation(() => mockImage),
}));

import { createSessionRoutes } from '../../controllers/sessionController';
import { createFileRoutes } from '../../controllers/fileController';
import { createVoiceRoutes } from '../../controllers/voiceRoutes';
import { SessionService } from '../../services/SessionService';
import { authMiddleware } from '../../middleware/auth';
import { errorHandler } from '../../middleware/errorHandler';

process.env.AUTH_DISABLED = 'true';

const OWNER = 'user-owner';
const OTHER = 'user-other';
const SESSION_ID = 'session-owned';
const LEGACY_ID = 'session-no-owner';
const UNKNOWN_ID = 'session-unknown';

const makeSession = (sessionId: string, userId?: string): Session =>
  ({
    sessionId,
    userId,
    title: 't',
    createdAt: Date.now(),
    lastActivity: Date.now(),
    status: SessionStatus.ACTIVE,
    conversationHistory: [],
    activePersonas: [],
    personaContexts: {},
    totalMessages: 0,
    isResumable: true,
    voiceSettings: { enabled: false, personaVoices: {}, playbackSettings: {} },
  }) as unknown as Session;

interface RouteCase {
  name: string;
  method: 'get' | 'post' | 'put' | 'delete' | 'patch';
  /** Path under /api, with `:sid` replaced by the session id under test. */
  path: string;
  body?: Record<string, unknown>;
  /** Attach a multipart document instead of a JSON body. */
  upload?: boolean;
  /** Status the owner receives. */
  ownerStatus: number;
}

const ROUTES: RouteCase[] = [
  // sessionController
  { name: 'POST messages', method: 'post', path: '/sessions/:sid/messages', body: { content: 'hi' }, ownerStatus: 200 },
  { name: 'PUT personas', method: 'put', path: '/sessions/:sid/personas', body: { activePersonas: ['p1'] }, ownerStatus: 200 },
  { name: 'DELETE personas', method: 'delete', path: '/sessions/:sid/personas', ownerStatus: 200 },
  { name: 'GET summary', method: 'get', path: '/sessions/:sid/summary', ownerStatus: 200 },
  { name: 'DELETE session', method: 'delete', path: '/sessions/:sid', ownerStatus: 204 },
  { name: 'POST documents', method: 'post', path: '/sessions/:sid/documents', upload: true, ownerStatus: 201 },
  { name: 'GET documents', method: 'get', path: '/sessions/:sid/documents', ownerStatus: 200 },
  { name: 'DELETE document', method: 'delete', path: '/sessions/:sid/documents/d1', ownerStatus: 204 },
  { name: 'POST images/initiate', method: 'post', path: '/sessions/:sid/images/initiate', body: { fileName: 'a.png' }, ownerStatus: 201 },
  { name: 'POST image chunks', method: 'post', path: '/sessions/:sid/images/i1/chunks', body: { chunkIndex: 0 }, ownerStatus: 200 },
  { name: 'POST image complete', method: 'post', path: '/sessions/:sid/images/i1/complete', ownerStatus: 200 },
  { name: 'GET image', method: 'get', path: '/sessions/:sid/images/i1', ownerStatus: 200 },
  { name: 'GET voice-settings', method: 'get', path: '/sessions/:sid/voice-settings', ownerStatus: 200 },
  {
    name: 'PUT voice-settings',
    method: 'put',
    path: '/sessions/:sid/voice-settings',
    body: { enabled: true, personaVoices: {}, playbackSettings: { autoPlay: true, volume: 0.5, speed: 1 } },
    ownerStatus: 200,
  },
  { name: 'GET session', method: 'get', path: '/sessions/:sid', ownerStatus: 200 },
  // fileController
  { name: 'POST files/initiate', method: 'post', path: '/sessions/:sid/files/initiate', body: { fileName: 'a.txt', fileType: 'text/plain', fileSize: 10 }, ownerStatus: 200 },
  { name: 'POST file complete', method: 'post', path: '/sessions/:sid/files/f1/complete', ownerStatus: 200 },
  { name: 'GET files', method: 'get', path: '/sessions/:sid/files', ownerStatus: 200 },
  { name: 'DELETE file', method: 'delete', path: '/sessions/:sid/files/f1', ownerStatus: 200 },
  { name: 'PATCH file associations', method: 'patch', path: '/sessions/:sid/files/f1/associations', body: { isGlobal: true }, ownerStatus: 200 },
  // voiceRoutes
  { name: 'GET voices session voice-settings', method: 'get', path: '/voices/sessions/:sid/voice-settings', ownerStatus: 200 },
  {
    name: 'PUT voices session voice-settings',
    method: 'put',
    path: '/voices/sessions/:sid/voice-settings',
    body: { enabled: true, personaVoices: {}, playbackSettings: { autoPlay: true, volume: 0.5, speed: 1 } },
    ownerStatus: 200,
  },
];

describe('session ownership on :sessionId routes', () => {
  let sessionService: SessionService;
  let app: express.Application;
  let appNoAuth: express.Application;
  let routers: Router[];
  const serviceSpies: jest.SpyInstance[] = [];

  const build = (withAuth: boolean) => {
    const a = express();
    a.use(express.json());
    // Mirrors index.ts: rate limiting runs ahead of authentication.
    a.use('/api', rateLimit({ windowMs: 60_000, limit: 100_000 }));
    if (withAuth) {
      a.use('/api', authMiddleware);
    }
    a.use('/api/sessions', createSessionRoutes(sessionService));
    a.use('/api/sessions', createFileRoutes(sessionService));
    a.use('/api/voices', createVoiceRoutes(sessionService));
    a.use(errorHandler);
    return a;
  };

  const send = (a: express.Application, c: RouteCase, sid: string, user?: string) => {
    let req = request(a)[c.method](`/api${c.path.replace(':sid', sid)}`);
    if (user) {
      req = req.set('x-dev-user-id', user);
    }
    if (c.upload) {
      return req.attach('document', Buffer.from('hello'), { filename: 'a.txt', contentType: 'text/plain' });
    }
    return c.body ? req.send(c.body) : req;
  };

  const allCollaboratorMocks = () => [
    ...Object.values(mockStorage),
    mockProcessing.processFile,
    ...Object.values(mockImage),
    mockContext.canAddFileContext,
    ...serviceSpies,
  ];

  beforeAll(() => {
    sessionService = new SessionService();
    const sessions = (sessionService as unknown as { sessions: Map<string, Session> }).sessions;
    sessions.set(SESSION_ID, makeSession(SESSION_ID, OWNER));
    sessions.set(LEGACY_ID, makeSession(LEGACY_ID, undefined));

    // Mutating / expensive service calls: stubbed so the owner path succeeds
    // and so we can assert they are not reached for anyone else.
    const stub = (name: string, value: unknown) =>
      serviceSpies.push(jest.spyOn(sessionService as never, name as never).mockResolvedValue(value as never));
    stub('processMessage', []);
    stub('updateSessionPersonas', { activePersonas: [] });
    stub('resetSessionPersonas', undefined);
    stub('generateSessionSummary', { summary: 's' });
    stub('endSession', undefined);
    stub('addDocumentToSession', { documentId: 'd1' });
    stub('getSessionDocuments', []);
    stub('removeDocumentFromSession', undefined);
    stub('updateVoiceSettings', { voiceSettings: { enabled: true } });
    stub('updateSession', undefined);

    mockContext.canAddFileContext.mockReturnValue({ canAdd: true });
    mockStorage.generateUploadUrl.mockResolvedValue({ fileId: 'f1', uploadUrl: 'u', expiresIn: 1, s3Key: 'k' });
    mockStorage.getFileMetadata.mockResolvedValue({ s3Key: 'k', fileName: 'a', fileType: 'text/plain', associatedPersonas: [] });
    mockStorage.fileExists.mockResolvedValue(true);
    mockStorage.verifyUploadedObject.mockResolvedValue({ versionId: 'v1', fileType: 'text/plain' });
    mockStorage.downloadFile.mockResolvedValue(Buffer.from('x'));
    mockProcessing.processFile.mockResolvedValue({ extractedText: 't', chunks: [], tokenCount: 1 });
    mockStorage.listSessionFiles.mockResolvedValue([]);
    mockImage.initiateImageUpload.mockResolvedValue({ imageId: 'i1' });
    mockImage.uploadImageChunk.mockResolvedValue({});
    mockImage.completeImageUpload.mockResolvedValue({ imageAttachment: { fileName: 'a.png' } });
    mockImage.getImageAttachment.mockResolvedValue({ imageId: 'i1' });

    app = build(true);
    appNoAuth = build(false);
    routers = [
      createSessionRoutes(sessionService),
      createFileRoutes(sessionService),
      createVoiceRoutes(sessionService),
    ];
  });

  beforeEach(() => {
    allCollaboratorMocks().forEach(m => m.mockClear());
  });

  describe.each(ROUTES)('$name', c => {
    it('allows the owner', async () => {
      const res = await send(app, c, SESSION_ID, OWNER);
      expect(res.status).toBe(c.ownerStatus);
    });

    it('returns 404 to a different authenticated user and touches nothing', async () => {
      const res = await send(app, c, SESSION_ID, OTHER);
      expect(res.status).toBe(404);
      allCollaboratorMocks().forEach(m => expect(m).not.toHaveBeenCalled());
    });

    it('returns the same 404 body for an unknown id as for a non-owner', async () => {
      const unknown = await send(app, c, UNKNOWN_ID, OWNER);
      const other = await send(app, c, SESSION_ID, OTHER);
      expect(unknown.status).toBe(404);
      expect(other.status).toBe(404);
      const strip = (b: Record<string, unknown>) => ({ ...b, timestamp: 0, message: '', resourceId: '' });
      expect(strip(other.body)).toEqual(strip(unknown.body));
      // The message echoes only the id the caller supplied, never a stored one.
      expect(JSON.stringify(other.body)).not.toContain('session-unknown');
      allCollaboratorMocks().forEach(m => expect(m).not.toHaveBeenCalled());
    });

    it('denies a session that has no userId (fail closed)', async () => {
      const res = await send(app, c, LEGACY_ID, OWNER);
      expect(res.status).toBe(404);
      allCollaboratorMocks().forEach(m => expect(m).not.toHaveBeenCalled());
    });

    it('rejects a request with no authenticated identity', async () => {
      const res = await send(appNoAuth, c, SESSION_ID);
      expect(res.status).toBe(401);
      allCollaboratorMocks().forEach(m => expect(m).not.toHaveBeenCalled());
    });
  });

  it('covers every :sessionId route registered on the routers', () => {
    const registered: string[] = [];
    for (const router of routers) {
      for (const layer of (router as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }> }).stack) {
        if (layer.route && layer.route.path.includes(':sessionId')) {
          for (const m of Object.keys(layer.route.methods)) {
            registered.push(`${m} ${layer.route.path}`);
          }
        }
      }
    }
    const tested = ROUTES.map(c => {
      // Sessions and file routers are mounted at /api/sessions; the voice
      // router is mounted at /api/voices and keeps its own /sessions segment.
      const inRouter = c.path.startsWith('/voices') ? c.path.slice('/voices'.length) : c.path.slice('/sessions'.length);
      const template = inRouter
        .replace(':sid', ':sessionId')
        .replace('/d1', '/:documentId')
        .replace('/i1', '/:imageId')
        .replace('/f1', '/:fileId');
      return `${c.method} ${template}`;
    });
    expect([...registered].sort()).toEqual([...tested].sort());
  });

  describe('upload validation', () => {
    const initiate = (body: unknown) =>
      request(app).post(`/api/sessions/${SESSION_ID}/files/initiate`).set('x-dev-user-id', OWNER).send(body as object);
    const complete = () =>
      request(app).post(`/api/sessions/${SESSION_ID}/files/f1/complete`).set('x-dev-user-id', OWNER);

    it.each([
      ['a fractional size', { fileName: 'a.txt', fileType: 'text/plain', fileSize: 1.5 }],
      ['a size sent as a string', { fileName: 'a.txt', fileType: 'text/plain', fileSize: '10' }],
      ['a zero size', { fileName: 'a.txt', fileType: 'text/plain', fileSize: 0 }],
      ['a missing size', { fileName: 'a.txt', fileType: 'text/plain' }],
      ['a missing file name', { fileType: 'text/plain', fileSize: 10 }],
      ['a size over 25MB', { fileName: 'a.txt', fileType: 'text/plain', fileSize: 25 * 1024 * 1024 + 1 }],
    ])('rejects initiate with %s and signs nothing', async (_label, body) => {
      const res = await initiate(body);
      expect(res.status).toBe(400);
      expect(mockStorage.generateUploadUrl).not.toHaveBeenCalled();
    });

    it('accepts a size of exactly 25MB', async () => {
      const res = await initiate({ fileName: 'a.txt', fileType: 'text/plain', fileSize: 25 * 1024 * 1024 });
      expect(res.status).toBe(200);
    });

    it('downloads and processes the verified version with the verified type', async () => {
      mockStorage.verifyUploadedObject.mockResolvedValueOnce({ versionId: 'v-verified', fileType: 'text/csv' });
      const res = await complete();
      expect(res.status).toBe(200);
      expect(mockStorage.downloadFile).toHaveBeenCalledWith('k', 'v-verified');
      expect(mockProcessing.processFile).toHaveBeenCalledWith(expect.anything(), 'a', 'text/csv');
    });

    it('fails complete with 400 and never downloads when the stored object does not match', async () => {
      mockStorage.verifyUploadedObject.mockRejectedValueOnce(new ValidationException('Uploaded file size does not match the declared size'));
      const res = await complete();
      expect(res.status).toBe(400);
      expect(mockStorage.downloadFile).not.toHaveBeenCalled();
      expect(mockProcessing.processFile).not.toHaveBeenCalled();
      expect(mockStorage.updateFileStatus).toHaveBeenCalledWith(
        SESSION_ID,
        'f1',
        FileProcessingStatus.FAILED,
        'Uploaded file size does not match the declared size'
      );
    });
  });
});
