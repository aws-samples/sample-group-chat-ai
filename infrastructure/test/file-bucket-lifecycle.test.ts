// Copyright 2025 Amazon.com, Inc. or its affiliates.
// SPDX-License-Identifier: MIT-0

import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { GroupChatAIStack } from '../lib/group-chat-ai-stack';

const env = { account: '123456789012', region: 'us-west-2' };

let backend: Template;

beforeAll(() => {
  const app = new cdk.App();
  backend = Template.fromStack(new GroupChatAIStack(app, 'Backend', { env, environment: 'dev' }));
});

describe('file bucket lifecycle', () => {
  const fileBucketRules = (): any[] => {
    const buckets = backend.findResources('AWS::S3::Bucket');
    const [, bucket] = Object.entries(buckets).find(([id]) => id.startsWith('FileStorageBucket')) as [string, any];
    return bucket.Properties.LifecycleConfiguration.Rules;
  };

  test('expires uploads still tagged upload=pending after one day', () => {
    const rule = fileBucketRules().find(r => r.Id === 'ExpirePendingUploads');
    expect(rule).toBeDefined();
    expect(rule.Status).toBe('Enabled');
    expect(rule.TagFilters).toEqual([{ Key: 'upload', Value: 'pending' }]);
    expect(rule.ExpirationInDays).toBe(1);
    expect(rule.NoncurrentVersionExpiration).toEqual({ NoncurrentDays: 1 });
  });

  test('aborts incomplete multipart uploads', () => {
    const rule = fileBucketRules().find(r => r.Id === 'AbortIncompleteMultipartUploads');
    expect(rule.AbortIncompleteMultipartUpload).toEqual({ DaysAfterInitiation: 1 });
  });

  test('keeps the 90 day retention of completed files and does not tag-filter it', () => {
    const rule = fileBucketRules().find(r => r.Id === 'DeleteOldFiles');
    expect(rule.ExpirationInDays).toBe(90);
    expect(rule.TagFilters).toBeUndefined();
  });

  test('task role can tag objects and delete a rejected object version', () => {
    const actions = Object.values(backend.findResources('AWS::IAM::Policy')).flatMap((p: any) =>
      p.Properties.PolicyDocument.Statement.flatMap((st: any) => [].concat(st.Action))
    );
    expect(actions).toEqual(
      expect.arrayContaining(['s3:PutObjectTagging', 's3:PutObjectVersionTagging', 's3:DeleteObjectVersion', 's3:GetObjectVersion'])
    );
  });
});
