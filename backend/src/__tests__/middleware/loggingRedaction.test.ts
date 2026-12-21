// Copyright 2025 Amazon.com, Inc. or its affiliates.
// SPDX-License-Identifier: MIT-0

import http from 'http';
import express from 'express';
import request from 'supertest';

const mockLogger = {
  error: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  debug: jest.fn(),
};

jest.mock('../../config/logger', () => ({ createLogger: () => mockLogger }));

import { errorHandler } from '../../middleware/errorHandler';
import { requestLogger } from '../../middleware/requestLogger';

const SECRET_PROMPT = 'my private prompt text';
const SECRET_TOKEN = 'eyJ.super.secret';

function loggedText(): string {
  return JSON.stringify(
    [mockLogger.error, mockLogger.info, mockLogger.warn, mockLogger.debug].map(fn => fn.mock.calls)
  );
}

describe('request and error logging (GC-4)', () => {
  let server: http.Server;
  let consoleSpy: jest.SpyInstance;

  beforeAll(done => {
    const app = express();
    app.use(express.json());
    app.use(requestLogger);
    app.post('/boom', () => {
      throw new Error(`failed on ${SECRET_PROMPT}`);
    });
    app.use(errorHandler);
    server = http.createServer(app).listen(0, '127.0.0.1', done);
  });

  afterAll(done => {
    server.close(() => done());
  });

  beforeEach(() => {
    jest.clearAllMocks();
    consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  it('logs the error class, method and path only', async () => {
    const res = await request(server)
      .post(`/boom?access_token=${SECRET_TOKEN}`)
      .send({ content: SECRET_PROMPT });
    expect(res.status).toBe(500);

    expect(mockLogger.error).toHaveBeenCalledTimes(1);
    const [, meta] = mockLogger.error.mock.calls[0];
    expect(meta).toEqual({ errorClass: 'Error', method: 'POST', path: '/boom' });
  });

  it('keeps prompts, tokens, queries and error messages out of every log sink', async () => {
    await request(server)
      .post(`/boom?access_token=${SECRET_TOKEN}`)
      .set('Authorization', `Bearer ${SECRET_TOKEN}`)
      .send({ content: SECRET_PROMPT });

    const everything = loggedText() + JSON.stringify(consoleSpy.mock.calls);
    expect(everything).not.toContain(SECRET_PROMPT);
    expect(everything).not.toContain(SECRET_TOKEN);
    expect(everything).not.toContain('access_token');
    expect(everything).toContain('/boom');
  });

  it('does not print request lines directly to the console', async () => {
    await request(server).post('/boom').send({});
    expect(consoleSpy).not.toHaveBeenCalled();
  });
});
