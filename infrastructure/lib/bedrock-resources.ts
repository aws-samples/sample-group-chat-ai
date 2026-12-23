/**
 * Copyright 2025 Amazon.com, Inc. or its affiliates.
 * SPDX-License-Identifier: MIT-0
 */

/** Geographic or global prefix of a cross-Region inference profile ID, e.g. `us.` or `global.`. */
const INFERENCE_PROFILE_PREFIX = /^(us|eu|apac|au|ca|jp|us-gov|global)\./;

export interface BedrockInvokeResources {
  /** Inference profile ARNs in the deployment account and Region. */
  readonly profileArns: string[];
  /**
   * Foundation model ARNs a profile routes to. The Region segment is a wildcard
   * because a cross-Region profile spans Regions (global profiles use an empty
   * Region). Only valid together with a `bedrock:InferenceProfileArn` condition.
   */
  readonly viaProfileModelArns: string[];
  /** Foundation model ARNs in the deployment Region, for models used without a profile. */
  readonly directModelArns: string[];
}

/**
 * Work out the Bedrock resources the task role needs for the configured model
 * IDs. A model ID that starts with a profile prefix is an inference profile;
 * an `arn:` value is used as given; anything else is a foundation model ID.
 */
export function bedrockInvokeResources(
  modelIds: string[],
  region: string,
  account: string
): BedrockInvokeResources {
  const profileArns = new Set<string>();
  const viaProfileModelArns = new Set<string>();
  const directModelArns = new Set<string>();

  for (const raw of modelIds) {
    const id = raw.trim();
    if (!id) {
      continue;
    }
    if (id.startsWith('arn:')) {
      // An ARN is taken as written. Profile ARNs also need the models behind
      // them, whose names come from the last path segment.
      if (id.includes(':inference-profile/')) {
        profileArns.add(id);
        const model = id.split('/').pop() ?? '';
        viaProfileModelArns.add(`arn:aws:bedrock:*::foundation-model/${model.replace(INFERENCE_PROFILE_PREFIX, '')}`);
      } else {
        directModelArns.add(id);
      }
    } else if (INFERENCE_PROFILE_PREFIX.test(id)) {
      profileArns.add(`arn:aws:bedrock:${region}:${account}:inference-profile/${id}`);
      viaProfileModelArns.add(`arn:aws:bedrock:*::foundation-model/${id.replace(INFERENCE_PROFILE_PREFIX, '')}`);
    } else {
      directModelArns.add(`arn:aws:bedrock:${region}::foundation-model/${id}`);
    }
  }

  return {
    profileArns: [...profileArns],
    viaProfileModelArns: [...viaProfileModelArns],
    directModelArns: [...directModelArns],
  };
}
