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
});
