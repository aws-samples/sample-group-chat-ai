// Copyright 2025 Amazon.com, Inc. or its affiliates.
// SPDX-License-Identifier: MIT-0

import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { GroupChatAIStack } from '../lib/group-chat-ai-stack';
import { GroupChatAIFrontendStack } from '../lib/group-chat-ai-frontend-stack';

const env = { account: '123456789012', region: 'us-west-2' };

let backend: Template;
let frontend: Template;

beforeAll(() => {
  const app = new cdk.App();
  const backendStack = new GroupChatAIStack(app, 'Backend', { env, environment: 'dev' });
  const frontendStack = new GroupChatAIFrontendStack(app, 'Frontend', {
    env,
    environment: 'dev',
    albDnsName: backendStack.service.loadBalancer.loadBalancerDnsName,
  });
  backend = Template.fromStack(backendStack);
  frontend = Template.fromStack(frontendStack);
});

describe('ALB origin verification', () => {
  test('generates the header secret in Secrets Manager', () => {
    backend.hasResourceProperties('AWS::SecretsManager::Secret', {
      Name: 'group-chat-ai/dev/origin-verify',
      GenerateSecretString: Match.objectLike({ PasswordLength: 40 }),
    });
  });

  test('listener default action is a fixed 403', () => {
    backend.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
      Port: 80,
      DefaultActions: [
        Match.objectLike({ Type: 'fixed-response', FixedResponseConfig: Match.objectLike({ StatusCode: '403' }) }),
      ],
    });
  });

  test('listener has no default forward action', () => {
    const listeners = backend.findResources('AWS::ElasticLoadBalancingV2::Listener');
    for (const l of Object.values(listeners)) {
      for (const a of (l as any).Properties.DefaultActions) {
        expect(a.Type).not.toBe('forward');
      }
    }
  });

  test('a rule forwards only when the header matches the secret', () => {
    backend.hasResourceProperties('AWS::ElasticLoadBalancingV2::ListenerRule', {
      Priority: 1,
      Conditions: [
        {
          Field: 'http-header',
          HttpHeaderConfig: {
            HttpHeaderName: 'x-origin-verify',
            Values: [Match.anyValue()],
          },
        },
      ],
      Actions: [Match.objectLike({ Type: 'forward' })],
    });
    // The compared value is a Secrets Manager reference, never a literal.
    const rules = backend.findResources('AWS::ElasticLoadBalancingV2::ListenerRule');
    const values = Object.values(rules).map((r: any) => r.Properties.Conditions[0].HttpHeaderConfig.Values[0]);
    expect(JSON.stringify(values)).toContain('{{resolve:secretsmanager:');
    expect(JSON.stringify(values)).toContain('OriginVerifySecret');
  });

  test('exactly one forwarding rule exists and it is header-gated', () => {
    const rules = backend.findResources('AWS::ElasticLoadBalancingV2::ListenerRule');
    expect(Object.keys(rules)).toHaveLength(1);
  });

  test('the ALB security group still admits only the CloudFront prefix list', () => {
    const sgs = backend.findResources('AWS::EC2::SecurityGroup');
    for (const sg of Object.values(sgs)) {
      expect(JSON.stringify((sg as any).Properties.SecurityGroupIngress ?? [])).not.toContain('0.0.0.0/0');
    }
    backend.hasResourceProperties('AWS::EC2::SecurityGroupIngress', Match.objectLike({ SourcePrefixListId: Match.anyValue() }));
  });
});

describe('CloudFront origin header', () => {
  test('sends the secret, not a literal', () => {
    const dists = frontend.findResources('AWS::CloudFront::Distribution');
    const text = JSON.stringify(dists);
    expect(text).toContain('{{resolve:secretsmanager:');
    expect(text).toContain('group-chat-ai/dev/origin-verify');
    expect(text).not.toContain('group-chat-ai-frontend"');
  });

  test('API origin carries the x-origin-verify custom header', () => {
    frontend.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: {
        Origins: Match.arrayWith([
          Match.objectLike({
            OriginCustomHeaders: [{ HeaderName: 'x-origin-verify', HeaderValue: Match.anyValue() }],
          }),
        ]),
      },
    });
  });
});
