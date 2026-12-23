// Copyright 2025 Amazon.com, Inc. or its affiliates.
// SPDX-License-Identifier: MIT-0

import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { GroupChatAIStack } from '../lib/group-chat-ai-stack';
import { GroupChatAIFrontendStack } from '../lib/group-chat-ai-frontend-stack';
import { bedrockInvokeResources } from '../lib/bedrock-resources';

const env = { account: '123456789012', region: 'us-west-2' };

function synth(context?: Record<string, string>) {
  const app = new cdk.App({ context });
  const backendStack = new GroupChatAIStack(app, 'Backend', { env, environment: 'dev' });
  const frontendStack = new GroupChatAIFrontendStack(app, 'Frontend', {
    env,
    environment: 'dev',
    albDnsName: backendStack.service.loadBalancer.loadBalancerDnsName,
  });
  return { backend: Template.fromStack(backendStack), frontend: Template.fromStack(frontendStack) };
}

/** Every statement in every IAM policy of the template. */
function statements(template: Template): any[] {
  return Object.values(template.findResources('AWS::IAM::Policy')).flatMap(
    (p: any) => p.Properties.PolicyDocument.Statement
  );
}

const withAction = (template: Template, action: string) =>
  statements(template).filter(s => [].concat(s.Action).includes(action as never));

const resourcesOf = (s: any): unknown[] => [].concat(s.Resource);

describe('bedrockInvokeResources', () => {
  const region = 'us-west-2';
  const account = '123456789012';

  test('inference profile IDs map to the profile and the model behind it', () => {
    expect(bedrockInvokeResources(['us.anthropic.claude-sonnet-5-5'], region, account)).toEqual({
      profileArns: ['arn:aws:bedrock:us-west-2:123456789012:inference-profile/us.anthropic.claude-sonnet-5-5'],
      viaProfileModelArns: ['arn:aws:bedrock:*::foundation-model/anthropic.claude-sonnet-5-5'],
      directModelArns: [],
    });
  });

  test('global profiles are recognized', () => {
    const r = bedrockInvokeResources(['global.anthropic.claude-sonnet-5-5'], region, account);
    expect(r.profileArns).toHaveLength(1);
    expect(r.viaProfileModelArns).toEqual(['arn:aws:bedrock:*::foundation-model/anthropic.claude-sonnet-5-5']);
  });

  test('plain model IDs map to a foundation model in the deployment Region', () => {
    expect(bedrockInvokeResources(['anthropic.claude-haiku-5-5'], region, account)).toEqual({
      profileArns: [],
      viaProfileModelArns: [],
      directModelArns: ['arn:aws:bedrock:us-west-2::foundation-model/anthropic.claude-haiku-5-5'],
    });
  });

  test('duplicates and blanks are dropped, ARNs are kept as given', () => {
    const r = bedrockInvokeResources(
      ['us.a.m', 'us.a.m', '', 'arn:aws:bedrock:us-east-1:123456789012:inference-profile/eu.a.n'],
      region,
      account
    );
    expect(r.profileArns).toEqual([
      'arn:aws:bedrock:us-west-2:123456789012:inference-profile/us.a.m',
      'arn:aws:bedrock:us-east-1:123456789012:inference-profile/eu.a.n',
    ]);
    expect(r.viaProfileModelArns).toEqual([
      'arn:aws:bedrock:*::foundation-model/a.m',
      'arn:aws:bedrock:*::foundation-model/a.n',
    ]);
  });
});

describe('task role permissions', () => {
  const { backend } = synth();

  test('no Bedrock or Polly statement grants a bare wildcard resource without a condition', () => {
    for (const s of [...withAction(backend, 'bedrock:InvokeModel'), ...withAction(backend, 'bedrock:InvokeModelWithResponseStream')]) {
      expect(resourcesOf(s)).not.toContain('*');
    }
    for (const s of withAction(backend, 'polly:SynthesizeSpeech')) {
      expect(s.Condition).toEqual({ StringEquals: { 'aws:RequestedRegion': 'us-west-2' } });
    }
  });

  test('Bedrock access covers the default profiles and their models only', () => {
    const invoke = withAction(backend, 'bedrock:InvokeModel');
    const all = invoke.flatMap(resourcesOf);
    expect(all).toEqual(
      expect.arrayContaining([
        'arn:aws:bedrock:us-west-2:123456789012:inference-profile/us.anthropic.claude-sonnet-5-5',
        'arn:aws:bedrock:us-west-2:123456789012:inference-profile/us.anthropic.claude-haiku-5-5',
        'arn:aws:bedrock:*::foundation-model/anthropic.claude-sonnet-5-5',
        'arn:aws:bedrock:*::foundation-model/anthropic.claude-haiku-5-5',
      ])
    );
    expect(all).toHaveLength(4);
  });

  test('the wildcard-Region model statement is tied to the inference profiles', () => {
    const viaProfile = withAction(backend, 'bedrock:InvokeModel').find(s =>
      resourcesOf(s).some(r => String(r).includes(':*::foundation-model/'))
    );
    expect(viaProfile.Condition.ArnLike['bedrock:InferenceProfileArn']).toEqual([
      'arn:aws:bedrock:us-west-2:123456789012:inference-profile/us.anthropic.claude-sonnet-5-5',
      'arn:aws:bedrock:us-west-2:123456789012:inference-profile/us.anthropic.claude-haiku-5-5',
    ]);
  });

  test('streaming uses the same scoped resources', () => {
    const a = withAction(backend, 'bedrock:InvokeModel').flatMap(resourcesOf);
    const b = withAction(backend, 'bedrock:InvokeModelWithResponseStream').flatMap(resourcesOf);
    expect(b).toEqual(a);
  });
});

describe('CORS', () => {
  const fileBucketCors = (template: Template) => {
    const buckets = template.findResources('AWS::S3::Bucket');
    const [, bucket] = Object.entries(buckets).find(([id]) => id.startsWith('FileStorageBucket')) as [string, any];
    return bucket.Properties.CorsConfiguration.CorsRules;
  };

  test('file bucket allows PUT with Content-Type from CloudFront-hosted sites by default, never *', () => {
    const { backend } = synth();
    expect(fileBucketCors(backend)).toEqual([
      {
        AllowedHeaders: ['Content-Type'],
        AllowedMethods: ['PUT'],
        AllowedOrigins: ['https://*.cloudfront.net'],
        MaxAge: 3000,
      },
    ]);
  });

  test('fileUploadOrigins pins the exact site origins', () => {
    const { backend } = synth({ fileUploadOrigins: 'https://app.example.com/, https://b.example.com' });
    expect(fileBucketCors(backend)[0].AllowedOrigins).toEqual(['https://app.example.com', 'https://b.example.com']);
  });

  test.each(['*', 'https://*', 'https://*.example.com', 'app.example.com', 'https://a.example.com/path'])(
    'fileUploadOrigins rejects %s',
    value => {
      expect(() => synth({ fileUploadOrigins: value })).toThrow(/explicit origins/);
    }
  );

  test('frontend bucket has no CORS rules and no distribution behavior allows all origins', () => {
    const { frontend } = synth();
    for (const b of Object.values(frontend.findResources('AWS::S3::Bucket')) as any[]) {
      expect(b.Properties.CorsConfiguration).toBeUndefined();
    }
    const dist = Object.values(frontend.findResources('AWS::CloudFront::Distribution'))[0] as any;
    const cfg = dist.Properties.DistributionConfig;
    for (const behavior of [cfg.DefaultCacheBehavior, ...cfg.CacheBehaviors]) {
      expect(behavior.ResponseHeadersPolicyId).toBeUndefined();
    }
    expect(frontend.findResources('AWS::CloudFront::ResponseHeadersPolicy')).toEqual({});
  });
});
