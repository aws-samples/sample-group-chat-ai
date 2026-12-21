// Copyright 2025 Amazon.com, Inc. or its affiliates.
// SPDX-License-Identifier: MIT-0

import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { GroupChatAIStack } from '../lib/group-chat-ai-stack';
import { GroupChatAIFrontendStack } from '../lib/group-chat-ai-frontend-stack';

const env = { account: '123456789012', region: 'us-west-2' };

let backend: Template;
let frontend: Template;

function synth(context?: Record<string, string>): { backend: Template; frontend: Template } {
  const app = new cdk.App({ context });
  const backendStack = new GroupChatAIStack(app, 'Backend', { env, environment: 'dev' });
  const frontendStack = new GroupChatAIFrontendStack(app, 'Frontend', {
    env,
    environment: 'dev',
    albDnsName: backendStack.service.loadBalancer.loadBalancerDnsName,
  });
  return { backend: Template.fromStack(backendStack), frontend: Template.fromStack(frontendStack) };
}

beforeAll(() => {
  ({ backend, frontend } = synth());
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

  test('the ALB security group admits exactly one ingress rule, from the CloudFront prefix list', () => {
    const sgs = backend.findResources('AWS::EC2::SecurityGroup');
    for (const sg of Object.values(sgs)) {
      expect(JSON.stringify((sg as any).Properties.SecurityGroupIngress ?? [])).not.toContain('0.0.0.0/0');
    }
    const prefixIngress = backend.findResources('AWS::EC2::SecurityGroupIngress', {
      Properties: { SourcePrefixListId: Match.anyValue() },
    });
    expect(Object.keys(prefixIngress)).toHaveLength(1);
    backend.hasResourceProperties('AWS::EC2::SecurityGroupIngress', { FromPort: 80, ToPort: 80, IpProtocol: 'tcp' });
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

describe('rotation', () => {
  const dump = (t: Template, type: string) => JSON.stringify(Object.values(t.findResources(type)));
  const VERSION = 'a1b2c3d4-0000-1111-2222-333344445555';

  test('without a version id the reference is unversioned', () => {
    expect(dump(backend, 'AWS::ElasticLoadBalancingV2::ListenerRule')).toContain(':SecretString:::}}');
  });

  test('originVerifyVersionId changes both the listener rule and the CloudFront header', () => {
    const pinned = synth({ originVerifyVersionId: VERSION });
    for (const [base, next, type] of [
      [backend, pinned.backend, 'AWS::ElasticLoadBalancingV2::ListenerRule'],
      [frontend, pinned.frontend, 'AWS::CloudFront::Distribution'],
    ] as const) {
      expect(dump(next, type)).toContain(VERSION);
      expect(dump(next, type)).not.toBe(dump(base, type));
    }
  });
});
