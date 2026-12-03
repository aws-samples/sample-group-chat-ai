// Copyright 2025 Amazon.com, Inc. or its affiliates.
// SPDX-License-Identifier: MIT-0

/**
 * Request-body checks for the OpenAI Chat Completions calls. The OpenAI client
 * is replaced with a stub, so no network call is made and no API key is used.
 */

jest.mock('../../config/ModelConfig', () => ({
  ModelConfig: {
    getInstance: () => ({
      getFullConfig: () =>
        Promise.resolve({
          personaModel: 'gpt-6.2-sol',
          routingModel: 'gpt-6-luna',
          personaProvider: 'openai',
          routingProvider: 'openai',
        }),
    }),
  },
}));

jest.mock('../../services/ContextManagementService', () => ({
  ContextManagementService: jest.fn().mockImplementation(() => ({})),
}));

jest.mock('../../config/logger', () => ({
  createLogger: () => ({ info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }),
}));

import { LLMService } from '../../services/LLMService';

describe('LLMService OpenAI request bodies', () => {
  const create = jest.fn();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let service: any;

  beforeEach(async () => {
    create.mockReset();
    create.mockResolvedValue({
      choices: [{ message: { content: ' ok ' } }],
      usage: { total_tokens: 3 },
    });
    service = new LLMService();
    await service.configLoaded;
    service.openaiClient = { chat: { completions: { create } } };
  });

  it('sends the vision request to a current model with image_url parts', async () => {
    const result = await service.callOpenAIWithVision('Describe it', {
      imageId: 'i1',
      fileName: 'a.png',
      fileType: 'image/png',
      fileSize: 3,
      uploadedAt: 0,
      isComplete: true,
      base64Data: 'QUJD',
    });

    expect(result).toBe('ok');
    const body = create.mock.calls[0][0];
    expect(body.model).toBe('gpt-6.2-sol');
    expect(body.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Describe it' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } },
        ],
      },
    ]);
    expect(body.max_completion_tokens).toEqual(expect.any(Number));
    expect(body).not.toHaveProperty('max_tokens');
    expect(body).not.toHaveProperty('temperature');
  });

  it('never sends a retired model name', async () => {
    await service.callOpenAIWithVision('x', {
      imageId: 'i1',
      fileName: 'a.png',
      fileType: 'image/png',
      fileSize: 3,
      uploadedAt: 0,
      isComplete: true,
      base64Data: 'QUJD',
    });
    expect(create.mock.calls[0][0].model).not.toMatch(/gpt-4-vision|gpt-3\.5|^gpt-4$/);
  });

  it('uses max_completion_tokens and no temperature for text calls', async () => {
    await service.callOpenAI('hello');
    const body = create.mock.calls[0][0];
    expect(body.max_completion_tokens).toEqual(expect.any(Number));
    expect(body).not.toHaveProperty('max_tokens');
    expect(body).not.toHaveProperty('temperature');
  });

  it('keeps temperature for a model that accepts it', async () => {
    await service.callOpenAISimple('hello', { model: 'gpt-4o', temperature: 0.2, maxTokens: 10 });
    const body = create.mock.calls[0][0];
    expect(body.temperature).toBe(0.2);
    expect(body.max_completion_tokens).toBe(10);
  });

  const image = {
    imageId: 'i1',
    fileName: 'a.png',
    fileType: 'image/png',
    fileSize: 3,
    uploadedAt: 0,
    isComplete: true,
    base64Data: 'QUJD',
  };

  it('reads OPENAI_VISION_MODEL at call time', async () => {
    process.env.OPENAI_VISION_MODEL = 'gpt-6-luna';
    try {
      await service.callOpenAIWithVision('x', image);
    } finally {
      delete process.env.OPENAI_VISION_MODEL;
    }
    expect(create.mock.calls[0][0].model).toBe('gpt-6-luna');
  });

  it('sends reasoning_effort low to reasoning models only', async () => {
    await service.callOpenAI('hello');
    await service.callOpenAIWithVision('x', image);
    await service.callOpenAISimple('hello', { model: 'gpt-4o', temperature: 0.2, maxTokens: 10 });
    expect(create.mock.calls[0][0].reasoning_effort).toBe('low');
    expect(create.mock.calls[1][0].reasoning_effort).toBe('low');
    expect(create.mock.calls[2][0]).not.toHaveProperty('reasoning_effort');
  });

  it('names the max tokens limit when a reasoning model returns no text', async () => {
    create.mockResolvedValue({ choices: [{ message: { content: '' }, finish_reason: 'length' }] });
    // callOpenAI wraps the error in a ServiceException and keeps it as `cause`.
    await expect(service.callOpenAI('hello')).rejects.toMatchObject({
      cause: { message: expect.stringMatching(/max tokens limit was reached/) },
    });
  });

  it('keeps the generic error for an empty reply that did not hit the limit', async () => {
    create.mockResolvedValue({ choices: [{ message: { content: null }, finish_reason: 'stop' }] });
    await expect(service.callOpenAI('hello')).rejects.toMatchObject({
      cause: { message: 'No response received from OpenAI' },
    });
  });

  it('routes through OpenAI with the routing model and reasoning_effort', async () => {
    service.config.routingProvider = 'openai';
    service.config.routingModel = 'gpt-6-luna';
    const result = await service.callRoutingModel('who speaks next', 0.3, 300);
    expect(result).toBe('ok');
    const body = create.mock.calls[0][0];
    expect(body.model).toBe('gpt-6-luna');
    expect(body.max_completion_tokens).toBe(300);
    expect(body.reasoning_effort).toBe('low');
    expect(body).not.toHaveProperty('temperature');
  });
});
