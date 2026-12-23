// Copyright 2025 Amazon.com, Inc. or its affiliates.
// SPDX-License-Identifier: MIT-0

import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { AwsSolutionsChecks } from 'cdk-nag';
import { GroupChatAIStack } from '../lib/group-chat-ai-stack';
import { getConfigLoader } from '../bin/config-loader';

const env = { account: '123456789012', region: 'us-west-2' };

/** Synthesize the backend stack with cdk-nag and an extra wildcard grant; return the validation failure text, if any. */
function nagReportFor(modelConfig: Record<string, string>): string {
  jest.spyOn(getConfigLoader(), 'getModelConfig').mockReturnValue(modelConfig);
  const app = new cdk.App();
  const stack = new GroupChatAIStack(app, 'Backend', { env, environment: 'dev' });
  const role = stack.node.findChild('GroupChatAITaskRole') as iam.Role;
  role.addToPolicy(new iam.PolicyStatement({ actions: ['sqs:*'], resources: ['*'] }));
  cdk.Validations.of(app).addPlugins(new AwsSolutionsChecks(app));
  try {
    app.synth();
    return '';
  } catch (error) {
    return String(error instanceof Error ? error.message : error);
  }
}

afterEach(() => jest.restoreAllMocks());

describe('cdk-nag on the task role', () => {
  test('a new wildcard grant is flagged with Bedrock models configured', () => {
    expect(
      nagReportFor({ personaModel: 'us.a.m1', routingModel: 'us.a.m2', llmProvider: 'bedrock', routingProvider: 'bedrock' })
    ).toContain('sqs:*');
  });

  test('a new wildcard grant is flagged when no model uses Bedrock', () => {
    expect(
      nagReportFor({ personaModel: 'gpt-x', routingModel: 'gpt-y', llmProvider: 'openai', routingProvider: 'openai' })
    ).toContain('sqs:*');
  });
});
