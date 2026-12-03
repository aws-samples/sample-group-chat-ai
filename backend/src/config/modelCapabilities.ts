// Copyright 2025 Amazon.com, Inc. or its affiliates.
// SPDX-License-Identifier: MIT-0

/**
 * Claude models released after Claude Opus 4.6 (Claude Opus 4.7 and 4.8, and
 * every 5.x model such as Sonnet 5.5 and Haiku 5.5) reject `temperature`
 * values other than 1.0 and reject `top_p` entirely, with a
 * ValidationException. Matching works on bare Anthropic API names
 * (`claude-sonnet-5-5`), Bedrock model IDs (`anthropic.claude-haiku-5-5`) and
 * inference profile IDs (`us.anthropic.claude-sonnet-5-5`).
 *
 * OpenAI reasoning models (o-series and gpt-5 and later) reject `temperature`
 * on Chat Completions unless reasoning is turned off, which GPT-6.2 Sol does
 * not allow, so it is omitted for them too.
 */
const OPENAI_REASONING_MODEL = /^(?:o\d|gpt-[5-9](?!\d))/;
const CLAUDE_FAMILY_VERSION = /claude-(?:opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d+))?/;

export function supportsSamplingParameters(modelId: string | undefined): boolean {
  if (!modelId) {
    return true;
  }
  if (modelId.includes('claude-mythos-preview') || OPENAI_REASONING_MODEL.test(modelId)) {
    return false;
  }

  const match = CLAUDE_FAMILY_VERSION.exec(modelId);
  if (!match) {
    return true;
  }

  const major = Number(match[1]);
  // A long second number is a release date (claude-sonnet-4-20250514), not a minor version.
  const minor = match[2] && match[2].length <= 2 ? Number(match[2]) : 0;
  if (major >= 5) {
    return false;
  }
  return !(major === 4 && minor >= 7);
}

/**
 * The temperature to send for `modelId`: the configured value for models
 * that accept it, or nothing for models that reject it, so they run at their
 * default.
 */
export function temperatureFor(
  modelId: string | undefined,
  temperature: number | undefined
): { temperature?: number } {
  if (temperature === undefined || !supportsSamplingParameters(modelId)) {
    return {};
  }
  return { temperature };
}

/**
 * `reasoning_effort` for OpenAI Chat Completions: `low` for reasoning models,
 * nothing for the rest. Reasoning tokens count toward `max_completion_tokens`,
 * so the default effort (`medium` on GPT-6.2 Sol) can use the whole token budget
 * and leave the reply empty. GPT-6.2 Sol rejects `none`, and OpenAI's migration
 * guide says to use `low` instead.
 */
export function reasoningEffortFor(modelId: string | undefined): { reasoning_effort?: 'low' } {
  return modelId && OPENAI_REASONING_MODEL.test(modelId) ? { reasoning_effort: 'low' } : {};
}

const CLAUDE_5_FAMILY = /claude-(opus|sonnet|haiku)-5(?:-\d{1,2})?(?![0-9])/;

/**
 * Converse `additionalModelRequestFields` that turn extended thinking off, for
 * Claude 5.x models that think by default. Each family takes a different value
 * (checked against Amazon Bedrock): Haiku 5.x accepts `disabled`, Sonnet 5.x
 * accepts only `between_tools`, and Opus 5.x cannot turn thinking off, so it
 * gets nothing. Every other model gets nothing.
 */
export function thinkingOffFor(modelId: string | undefined): {
  additionalModelRequestFields?: { thinking: { type: string } };
} {
  const family = modelId ? CLAUDE_5_FAMILY.exec(modelId)?.[1] : undefined;
  if (family === 'haiku') {
    return { additionalModelRequestFields: { thinking: { type: 'disabled' } } };
  }
  if (family === 'sonnet') {
    return { additionalModelRequestFields: { thinking: { type: 'between_tools' } } };
  }
  return {};
}
