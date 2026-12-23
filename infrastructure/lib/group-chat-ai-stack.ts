import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as ecsPatterns from 'aws-cdk-lib/aws-ecs-patterns';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as cr from 'aws-cdk-lib/custom-resources';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import { Platform } from 'aws-cdk-lib/aws-ecr-assets';
import { addNagSuppressions } from './nag-suppressions';
import { Construct } from 'constructs';
import { getConfigLoader } from '../bin/config-loader';
import { bedrockInvokeResources } from './bedrock-resources';

/**
 * Read a boolean CDK context value. `-c key=true` arrives as the string
 * "true", while cdk.json can hold a real boolean, so accept both. Anything
 * other than true/false fails synth rather than silently using the default.
 */
function parseBooleanContext(scope: Construct, key: string, defaultValue: boolean): boolean {
  const raw: unknown = scope.node.tryGetContext(key);
  if (raw === undefined || raw === null || raw === '') {
    return defaultValue;
  }
  if (raw === true || raw === 'true') {
    return true;
  }
  if (raw === false || raw === 'false') {
    return false;
  }
  throw new Error(`CDK context "${key}" must be true or false, got: ${JSON.stringify(raw)}`);
}

const DEFAULT_PERSONA_MODEL = 'us.anthropic.claude-sonnet-5-5';
const DEFAULT_ROUTING_MODEL = 'us.anthropic.claude-haiku-5-5';

/**
 * Origins allowed to upload to the file bucket from a browser.
 *
 * Use `-c fileUploadOrigins=https://app.example.com,https://other.example.com`
 * to set them explicitly. Otherwise the custom domain from config.json is used.
 * shortcut: with neither, the CloudFront domain of the site is not known when
 * this stack is created (the frontend stack depends on this one), so the
 * allowance is limited to CloudFront-hosted sites instead of one exact origin.
 * Set a custom domain or fileUploadOrigins to pin it exactly.
 */
function fileUploadOrigins(scope: Construct, environment: string): string[] {
  const raw: unknown = scope.node.tryGetContext('fileUploadOrigins');
  if (typeof raw === 'string' && raw.trim() !== '') {
    const origins = raw.split(',').map(o => o.trim().replace(/\/+$/, '')).filter(Boolean);
    for (const origin of origins) {
      if (origin.includes('*') || !/^https?:\/\/[^/]+$/.test(origin)) {
        throw new Error(`CDK context "fileUploadOrigins" must list explicit origins like https://app.example.com, got: ${origin}`);
      }
    }
    return origins;
  }
  const domain = getConfigLoader().getCustomDomainConfig(environment)?.domainName;
  return [domain ? `https://${domain}` : 'https://*.cloudfront.net'];
}

/** Header CloudFront adds to origin requests; the ALB listener rule requires it. */
export const ORIGIN_VERIFY_HEADER = 'x-origin-verify';

/** Name of the Secrets Manager secret holding the header value, shared by both stacks. */
export const originVerifySecretName = (environment: string): string =>
  `group-chat-ai/${environment}/origin-verify`;

/**
 * Header value as a Secrets Manager dynamic reference. CloudFormation resolves a
 * dynamic reference only when the resource using it is updated, so a changed
 * secret value alone does not reach the listener rule or the distribution.
 * Setting the CDK context value `originVerifyVersionId` to the secret's new
 * version id (printed by the put-secret-value command) pins the reference,
 * which changes both templates and forces both resources to update.
 */
export function originVerifyValue(scope: Construct, secretIdOrArn: string): string {
  const raw: unknown = scope.node.tryGetContext('originVerifyVersionId');
  const versionId = typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined;
  return cdk.SecretValue.secretsManager(secretIdOrArn, { versionId }).unsafeUnwrap();
}

export interface GroupChatAIStackProps extends cdk.StackProps {
  environment: string;
  frontendDomain?: string;
}

export class GroupChatAIStack extends cdk.Stack {
  public readonly vpc: ec2.Vpc;
  public readonly cluster: ecs.Cluster;
  public readonly service: ecsPatterns.ApplicationLoadBalancedFargateService;
  public readonly userPool: cognito.UserPool;
  public readonly userPoolClient: cognito.UserPoolClient;
  public readonly userPoolDomain: cognito.UserPoolDomain;
  public readonly userSessionsTable: dynamodb.Table;

  constructor(scope: Construct, id: string, props: GroupChatAIStackProps) {
    super(scope, id, props);

    const { environment, frontendDomain } = props;

    // Create DynamoDB table for user sessions
    this.userSessionsTable = new dynamodb.Table(this, 'UserSessionsTable', {
      partitionKey: {
        name: 'userId',
        type: dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'sessionId',
        type: dynamodb.AttributeType.STRING,
      },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      pointInTimeRecoverySpecification: {
        pointInTimeRecoveryEnabled: true,
        recoveryPeriodInDays: 30,
      },
      removalPolicy: environment === 'prod' ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
      timeToLiveAttribute: 'ttl',
    });

    // Add GSI for querying sessions by status
    this.userSessionsTable.addGlobalSecondaryIndex({
      indexName: 'UserIdStatusIndex',
      partitionKey: {
        name: 'userId',
        type: dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'status',
        type: dynamodb.AttributeType.STRING,
      },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // Add GSI for querying by lastActivity for cleanup
    this.userSessionsTable.addGlobalSecondaryIndex({
      indexName: 'LastActivityIndex',
      partitionKey: {
        name: 'userId',
        type: dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'lastActivity',
        type: dynamodb.AttributeType.NUMBER,
      },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // Create DynamoDB table for file metadata
    const fileMetadataTable = new dynamodb.Table(this, 'FileMetadataTable', {
      partitionKey: {
        name: 'sessionId',
        type: dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'fileId',
        type: dynamodb.AttributeType.STRING,
      },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      pointInTimeRecoverySpecification: {
        pointInTimeRecoveryEnabled: true,
        recoveryPeriodInDays: 30,
      },
      removalPolicy: environment === 'prod' ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
      timeToLiveAttribute: 'ttl',
    });

    // Add GSI for querying files by persona
    fileMetadataTable.addGlobalSecondaryIndex({
      indexName: 'PersonaFilesIndex',
      partitionKey: {
        name: 'sessionId',
        type: dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'uploadedAt',
        type: dynamodb.AttributeType.NUMBER,
      },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // Create S3 bucket for access logs
    const fileStorageLogsBucket = new s3.Bucket(this, 'FileStorageLogsBucket', {
      bucketName: `group-chat-ai-files-logs-${environment}-${this.account}`,
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      removalPolicy: environment === 'prod' ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: environment !== 'prod',
      lifecycleRules: [
        {
          id: 'DeleteOldLogs',
          enabled: true,
          expiration: cdk.Duration.days(90),
        },
      ],
    });

    // Suppress CDK Nag for logs bucket - logs bucket itself doesn't need access logging
    addNagSuppressions(fileStorageLogsBucket, [
      {
        id: 'AwsSolutions-S1',
        reason: 'This bucket is used for access logs only and does not require its own access logging to prevent recursive logging',
      },
    ]);

    // Create S3 bucket for file storage
    const fileStorageBucket = new s3.Bucket(this, 'FileStorageBucket', {
      bucketName: `group-chat-ai-files-${environment}-${this.account}`,
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      versioned: true,
      serverAccessLogsBucket: fileStorageLogsBucket,
      serverAccessLogsPrefix: 'file-storage-logs/',
      lifecycleRules: [
        {
          id: 'DeleteOldFiles',
          enabled: true,
          expiration: cdk.Duration.days(90),
          noncurrentVersionExpiration: cdk.Duration.days(30),
        },
      ],
      enforceSSL: true,
      removalPolicy: environment === 'prod' ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: environment !== 'prod',
    });

    // Browsers upload files straight to this bucket with a presigned PUT, so it
    // needs CORS for the site that hosts the app and nothing else. Only PUT and
    // the Content-Type header are used by the upload.
    const siteOrigins = fileUploadOrigins(this, environment);
    fileStorageBucket.addCorsRule({
      allowedMethods: [s3.HttpMethods.PUT],
      allowedOrigins: siteOrigins,
      allowedHeaders: ['Content-Type'],
      maxAge: 3000,
    });

    // Self sign-up is OFF by default: only an administrator can create users,
    // so a public deployment is not open to anyone who finds the URL. Turn it
    // on with `cdk deploy -c selfSignUpEnabled=true` (or set it under
    // "context" in cdk.json). The Cognito hosted login page shows its "Sign up"
    // link only when this is enabled.
    const selfSignUpEnabled = parseBooleanContext(this, 'selfSignUpEnabled', false);

    // Create Cognito User Pool
    this.userPool = new cognito.UserPool(this, 'GroupChatAIUserPool', {
      userPoolName: `group-chat-ai-${environment}`,
      selfSignUpEnabled,
      signInAliases: {
        email: true,
      },
      autoVerify: {
        email: true,
      },
      standardAttributes: {
        email: {
          required: true,
          mutable: true,
        },
        givenName: {
          required: true,
          mutable: true,
        },
        familyName: {
          required: true,
          mutable: true,
        },
      },
      passwordPolicy: {
        minLength: 8,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: true,
      },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      removalPolicy: environment === 'prod' ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
    });

    // Suppress CDK Nag findings for Cognito as requested
    addNagSuppressions(this.userPool, [
      {
        id: 'AwsSolutions-COG2',
        reason: 'MFA requirement suppressed per business requirements - application handles authentication flow without mandatory MFA'
      },
      {
        id: 'AwsSolutions-COG3',
        reason: 'Advanced Security Mode enforcement suppressed per business requirements - basic security sufficient for current use case'
      },
      {
        id: 'AwsSolutions-COG8',
        reason: 'Plus feature plan (threat protection) not enabled per business requirements - same decision as AwsSolutions-COG3; basic security sufficient for current use case'
      }
    ]);

    // Create User Pool Client
    this.userPoolClient = new cognito.UserPoolClient(this, 'GroupChatAIUserPoolClient', {
      userPool: this.userPool,
      userPoolClientName: `group-chat-ai-client-${environment}`,
      generateSecret: false, // For frontend applications
      authFlows: {
        userSrp: true,
        userPassword: false,
        adminUserPassword: false,
      },
      oAuth: {
        flows: {
          authorizationCodeGrant: true,
        },
        scopes: [
          cognito.OAuthScope.EMAIL,
          cognito.OAuthScope.OPENID,
          cognito.OAuthScope.PROFILE,
        ],
        callbackUrls: [
          'http://localhost:5173/callback', // For local development
          'https://localhost:5173/callback', // For local development with HTTPS
          ...(frontendDomain ? [`https://${frontendDomain}/callback`] : []),
        ],
        logoutUrls: [
          'http://localhost:5173/', // For local development
          'https://localhost:5173/', // For local development with HTTPS
          ...(frontendDomain ? [`https://${frontendDomain}/`] : []),
        ],
      },
      supportedIdentityProviders: [
        cognito.UserPoolClientIdentityProvider.COGNITO,
      ],
      refreshTokenValidity: cdk.Duration.days(30),
      accessTokenValidity: cdk.Duration.hours(1),
      idTokenValidity: cdk.Duration.hours(1),
    });

    // Create User Pool Domain with custom prefix
    this.userPoolDomain = new cognito.UserPoolDomain(this, 'GroupChatAIUserPoolDomain', {
      userPool: this.userPool,
      cognitoDomain: {
        domainPrefix: `group-chat-ai-${environment}`,
      },
    });

    // Create CloudWatch Log Group for ECS application logs
    const ecsLogGroup = new logs.LogGroup(this, 'GroupChatAIECSLogGroup', {
      logGroupName: `/aws/ecs/group-chat-ai-backend-${environment}`,
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Create separate CloudWatch Log Group for VPC Flow Logs
    const vpcFlowLogGroup = new logs.LogGroup(this, 'GroupChatAIVpcFlowLogGroup', {
      logGroupName: `/aws/vpc/flowlogs/group-chat-ai-vpc-${environment}`,
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Create VPC with public and private subnets
    this.vpc = new ec2.Vpc(this, 'GroupChatAIVpc', {
      maxAzs: 2,
      natGateways: 1,
      subnetConfiguration: [
        {
          cidrMask: 24,
          name: 'Public',
          subnetType: ec2.SubnetType.PUBLIC,
        },
        {
          cidrMask: 24,
          name: 'Private',
          subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
        },
      ],
      flowLogs: {
        'GroupChatAIVpcFlowLog': {
          destination: ec2.FlowLogDestination.toCloudWatchLogs(vpcFlowLogGroup),
          trafficType: ec2.FlowLogTrafficType.ALL,
        },
      },
    });

    // Create ECS Cluster
    this.cluster = new ecs.Cluster(this, 'GroupChatAICluster', {
      vpc: this.vpc,
      clusterName: `group-chat-ai-${environment}`,
      containerInsightsV2: ecs.ContainerInsights.ENABLED,
    });

    // Create task role with necessary permissions
    const taskRole = new iam.Role(this, 'GroupChatAITaskRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      description: 'Task role for Group Chat AI ECS service',
    });

    // Add permissions for CloudWatch Logs
    taskRole.addToPolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: [
        'logs:CreateLogStream',
        'logs:PutLogEvents',
      ],
      resources: [ecsLogGroup.logGroupArn],
    }));

    // Add permissions to read Parameter Store parameters
    taskRole.addToPolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: [
        'ssm:GetParameter',
        'ssm:GetParameters',
      ],
      resources: [
        `arn:aws:ssm:${this.region}:${this.account}:parameter/group-chat-ai/${environment}/persona-model`,
        `arn:aws:ssm:${this.region}:${this.account}:parameter/group-chat-ai/${environment}/routing-model`,
        `arn:aws:ssm:${this.region}:${this.account}:parameter/group-chat-ai/${environment}/llm-provider`,
        `arn:aws:ssm:${this.region}:${this.account}:parameter/group-chat-ai/${environment}/routing-provider`,
      ],
    }));

    // Model configuration comes from config.json (or the defaults). The same
    // IDs are written to Parameter Store below, so the task role is scoped to
    // exactly the models the service is configured to call. Changing a model
    // means changing the config and redeploying, which updates this policy.
    const configLoader = getConfigLoader();
    const modelConfig = configLoader.getModelConfig(environment);
    const personaModelId = modelConfig.personaModel || DEFAULT_PERSONA_MODEL;
    const routingModelId = modelConfig.routingModel || DEFAULT_ROUTING_MODEL;

    // Only models served through Bedrock need Bedrock permissions.
    const bedrockModelIds = [
      (modelConfig.llmProvider || 'bedrock') === 'bedrock' ? personaModelId : '',
      (modelConfig.routingProvider || 'bedrock') === 'bedrock' ? routingModelId : '',
    ];
    const bedrockResources = bedrockInvokeResources(bedrockModelIds, this.region, this.account);
    const bedrockActions = ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'];

    // Inference profiles in this account and Region.
    if (bedrockResources.profileArns.length > 0) {
      taskRole.addToPolicy(new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: bedrockActions,
        resources: bedrockResources.profileArns,
      }));
      // The models behind a cross-Region profile, usable only through that profile.
      taskRole.addToPolicy(new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: bedrockActions,
        resources: bedrockResources.viaProfileModelArns,
        conditions: {
          ArnLike: { 'bedrock:InferenceProfileArn': bedrockResources.profileArns },
        },
      }));
    }
    // Models configured by foundation model ID (no inference profile).
    if (bedrockResources.directModelArns.length > 0) {
      taskRole.addToPolicy(new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: bedrockActions,
        resources: bedrockResources.directModelArns,
      }));
    }

    // Polly speech synthesis. SynthesizeSpeech is the only Polly action the
    // service calls. It has no resource-level scoping for plain synthesis, so
    // the resource stays `*` and the Region is pinned instead.
    taskRole.addToPolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ['polly:SynthesizeSpeech'],
      resources: ['*'],
      conditions: { StringEquals: { 'aws:RequestedRegion': this.region } },
    }));

    // Add permissions for DynamoDB user sessions table
    const dynamodbPolicyStatement = new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: [
        'dynamodb:GetItem',
        'dynamodb:PutItem',
        'dynamodb:UpdateItem',
        'dynamodb:DeleteItem',
        'dynamodb:Query',
        'dynamodb:Scan',
        'dynamodb:BatchGetItem',
        'dynamodb:BatchWriteItem',
      ],
      resources: [
        this.userSessionsTable.tableArn,
        `${this.userSessionsTable.tableArn}/index/*`,
        fileMetadataTable.tableArn,
        `${fileMetadataTable.tableArn}/index/*`,
      ],
    });
    taskRole.addToPolicy(dynamodbPolicyStatement);

    // Add permissions for S3 file storage
    const s3PolicyStatement = new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: [
        's3:GetObject',
        's3:PutObject',
        's3:DeleteObject',
        's3:ListBucket',
      ],
      resources: [
        fileStorageBucket.bucketArn,
        `${fileStorageBucket.bucketArn}/*`,
      ],
    });
    taskRole.addToPolicy(s3PolicyStatement);

    // Suppress CDK Nag for legitimate Polly, Bedrock, DynamoDB and S3 wildcard usage - must apply to children (DefaultPolicy)
    addNagSuppressions(
      taskRole,
      [
        {
          id: 'AwsSolutions-IAM5',
          reason: 'polly:SynthesizeSpeech does not support resource-level scoping for plain synthesis (no lexicons); the action is the only Polly action granted and the policy is limited to the stack Region',
          appliesTo: ['Resource::*'],
        },
        // Only when a cross-Region profile is configured. With no appliesTo the
        // helper would acknowledge every IAM5 finding on the role.
        ...(bedrockResources.viaProfileModelArns.length > 0
          ? [{
              id: 'AwsSolutions-IAM5',
              reason: 'Cross-Region inference profiles route to the same foundation model in several Regions, so the Region segment of the model ARN is a wildcard; the model name is fixed and the statement is conditioned on the configured inference profile ARN',
              appliesTo: bedrockResources.viaProfileModelArns.map(arn => `Resource::${arn}`),
            }]
          : []),
        {
          id: 'AwsSolutions-IAM5',
          reason: 'Full access to user session table and index',
          appliesTo: ['Resource::<UserSessionsTable6F92E803.Arn>/index/*', 'Resource::<UserSessionsTable6F92E803.Arn>']
        },
        {
          id: 'AwsSolutions-IAM5',
          reason: 'Full access to file metadata table and index - GSI requires wildcard access pattern for query operations',
          appliesTo: [
            'Resource::<FileMetadataTableE69EBE66.Arn>/index/*',
          ]
        },
        {
          id: 'AwsSolutions-IAM5',
          reason: 'S3 bucket access required for file upload functionality - wildcard needed for user-generated file paths within the dedicated file storage bucket',
          appliesTo: [
            'Resource::<FileStorageBucket10E371B0.Arn>/*',
          ]
        }
      ]);





    if(!modelConfig.llmProvider){
      console.log('llmProvider not set')
    }
    if(!modelConfig.personaModel){
      console.log('personaModel not set')
    }
    if(!modelConfig.routingModel){
      console.log('routingModel not set')
    }
    if(!modelConfig.routingProvider){
      console.log('routingProvider not set')
    }


    new ssm.StringParameter(this, 'LlmProviderParameter', {
      parameterName: `/group-chat-ai/${environment}/llm-provider`,
      stringValue: modelConfig.llmProvider || 'bedrock',
      description: `LLM Provider configuration for Group Chat AI ${environment} environment`,
      tier: ssm.ParameterTier.STANDARD,
    });

    new ssm.StringParameter(this, 'PersonaModelParameter', {
      parameterName: `/group-chat-ai/${environment}/persona-model`,
      stringValue: personaModelId,
      description: `Persona Model configuration for Group Chat AI ${environment} environment`,
      tier: ssm.ParameterTier.STANDARD,
    });

    new ssm.StringParameter(this, 'RoutingModelParameter', {
      parameterName: `/group-chat-ai/${environment}/routing-model`,
      stringValue: routingModelId,
      description: `Routing Model configuration for Group Chat AI ${environment} environment`,
      tier: ssm.ParameterTier.STANDARD,
    });


    new ssm.StringParameter(this, 'RoutingProviderParameter', {
      parameterName: `/group-chat-ai/${environment}/routing-provider`,
      stringValue: modelConfig.routingProvider || 'bedrock',
      description: `Routing Provider configuration for Group Chat AI ${environment} environment`,
      tier: ssm.ParameterTier.STANDARD,
    });

    // Create S3 bucket for ALB access logs
    const albLogsBucket = new s3.Bucket(this, 'AlbAccessLogsBucket', {
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      versioned: true,
      lifecycleRules: [
        {
          id: 'DeleteOldLogs',
          enabled: true,
          expiration: cdk.Duration.days(90),
        },
      ],
      removalPolicy: environment === 'prod' ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
    });

    // Suppress CDK Nag for S3 access logs - ALB log bucket doesn't need its own access logs
    addNagSuppressions(albLogsBucket, [
      {
        id: 'AwsSolutions-S1',
        reason: 'ALB access logs bucket does not require additional server access logging - this is the logging destination itself'
      }
    ]);

    // Dynamically lookup CloudFront managed prefix list for current region
    const cloudFrontPrefixListLookup = new cr.AwsCustomResource(this, 'CloudFrontPrefixListLookup', {
      onUpdate: {
        service: 'EC2',
        action: 'describeManagedPrefixLists',
        parameters: {
          Filters: [
            {
              Name: 'prefix-list-name',
              Values: ['com.amazonaws.global.cloudfront.origin-facing']
            }
          ]
        },
        region: this.region,
        physicalResourceId: cr.PhysicalResourceId.of('cloudfront-prefix-list-lookup')
      },
      policy: cr.AwsCustomResourcePolicy.fromSdkCalls({
        resources: cr.AwsCustomResourcePolicy.ANY_RESOURCE
      })
    });

    // Suppress CDK Nag for CloudFront prefix list lookup - requires wildcard for EC2 describe operations
    addNagSuppressions(cloudFrontPrefixListLookup, [
      {
        id: 'AwsSolutions-IAM5',
        reason: 'EC2 DescribeManagedPrefixLists requires wildcard resource as prefix list IDs are dynamic and cannot be known at deployment time',
        appliesTo: ['Resource::*']
      },
      {
        id: 'AwsSolutions-IAM4',
        reason: 'Custom resource Lambda uses AWSLambdaBasicExecutionRole which is the standard AWS managed policy for Lambda execution',
        appliesTo: ['Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole']
      }
    ]);

    // Get the CloudFront prefix list ID from the lookup result
    const cloudFrontPrefixListId = cloudFrontPrefixListLookup.getResponseField('PrefixLists.0.PrefixListId');

    // Create Fargate service with Application Load Balancer
    this.service = new ecsPatterns.ApplicationLoadBalancedFargateService(this, 'GroupChatAIService', {
      cluster: this.cluster,
      serviceName: `group-chat-ai-${environment}`,
      cpu: 1024,
      memoryLimitMiB: 2048,
      desiredCount: 1,
      minHealthyPercent: 50,
      // The task runs on x86_64 Fargate. State it explicitly and build the image
      // for the same architecture below, so a deploy from an ARM machine (Apple
      // silicon, Graviton) does not ship an arm64 image that crashes on start
      // with "exec format error".
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.X86_64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
      taskImageOptions: {
        image: ecs.ContainerImage.fromAsset('..', {
          file: 'backend/Dockerfile',
          platform: Platform.LINUX_AMD64,
          exclude: [
            'cdk.out',
            'node_modules',
            'frontend',
            'backend/.env',
            'infrastructure/cdk.out/',
          ],
        }),
        containerPort: 3000,
        environment: {
          NODE_ENV: environment,
          PORT: '3000',
          LLM_TEMPERATURE: '0.7',
          LLM_MAX_TOKENS: '500',
          LLM_TIMEOUT: '10000',
          AWS_REGION: this.region,
          USER_SESSIONS_TABLE: this.userSessionsTable.tableName,
          FILE_METADATA_TABLE: fileMetadataTable.tableName,
          FILE_STORAGE_BUCKET: fileStorageBucket.bucketName,
          // Cognito configuration for backend JWT verification (authMiddleware).
          // Access tokens are verified against this pool/client; userId is
          // derived from the verified `sub` claim, not the request path/body.
          COGNITO_USER_POOL_ID: this.userPool.userPoolId,
          COGNITO_CLIENT_ID: this.userPoolClient.userPoolClientId,
          // Parameter Store parameter names for runtime lookup
          LLM_PROVIDER_PARAM: `/group-chat-ai/${environment}/llm-provider`,
          LLM_MODEL_PARAM: `/group-chat-ai/${environment}/persona-model`,
          ROUTING_PROVIDER_PARAM: `/group-chat-ai/${environment}/routing-provider`,
          ROUTING_MODEL_PARAM: `/group-chat-ai/${environment}/routing-model`,
        },
        logDriver: ecs.LogDrivers.awsLogs({
          streamPrefix: 'group-chat-ai',
          logGroup: ecsLogGroup,
        }),
        taskRole: taskRole,
      },
      publicLoadBalancer: true,
      listenerPort: 80,
      protocol: elbv2.ApplicationProtocol.HTTP,
    });

    // Remove the default security group rule that allows access from anywhere
    const albSecurityGroup = this.service.loadBalancer.connections.securityGroups[0];

    // Clear all ingress rules
    const cfnSecurityGroup = albSecurityGroup.node.defaultChild as ec2.CfnSecurityGroup;
    cfnSecurityGroup.addPropertyOverride('SecurityGroupIngress', []);

    // Add specific rule for CloudFront access only
    albSecurityGroup.addIngressRule(
      ec2.Peer.prefixList(cloudFrontPrefixListId),
      ec2.Port.tcp(80),
      'Allow CloudFront access only'
    );

    // Only forward requests that carry the secret header CloudFront adds to the
    // origin request. The prefix list above covers every CloudFront distribution,
    // so the header is what ties the ALB to this deployment's distribution.
    // The listener's default action answers 403; the rule below forwards.
    // The frontend stack reads the same secret by name (originVerifySecretName).
    // shortcut: the value is resolved at deploy time and only re-resolved when a
    // template changes, so rotation is manual: put a new secret value, then
    // redeploy both stacks with context originVerifyVersionId set to its version
    // id (see originVerifyValue). Automatic rotation would need a rotation Lambda.
    const originVerifySecret = new secretsmanager.Secret(this, 'OriginVerifySecret', {
      secretName: originVerifySecretName(environment),
      description: 'Value of the X-Origin-Verify header that CloudFront sends to the load balancer',
      generateSecretString: {
        excludePunctuation: true,
        passwordLength: 40,
      },
    });
    addNagSuppressions(originVerifySecret, [
      {
        id: 'AwsSolutions-SMG4',
        reason: 'The secret is a shared header value resolved at deploy time; rotating it is a manual step (new secret version, then redeploy both stacks with originVerifyVersionId set), so automatic rotation is not configured'
      }
    ]);
    const cfnListener = this.service.listener.node.defaultChild as elbv2.CfnListener;
    cfnListener.addPropertyOverride('DefaultActions', [
      {
        Type: 'fixed-response',
        FixedResponseConfig: {
          StatusCode: '403',
          ContentType: 'text/plain',
          MessageBody: 'Forbidden',
        },
      },
    ]);
    new elbv2.ApplicationListenerRule(this, 'OriginVerifyRule', {
      listener: this.service.listener,
      priority: 1,
      conditions: [
        elbv2.ListenerCondition.httpHeader(ORIGIN_VERIFY_HEADER, [originVerifyValue(this, originVerifySecret.secretArn)]),
      ],
      action: elbv2.ListenerAction.forward([this.service.targetGroup]),
    });

    // Enable ALB access logs
    this.service.loadBalancer.logAccessLogs(albLogsBucket, 'alb-access-logs');

    // Suppress CDK Nag for ECS task execution role - uses AWS managed policy for basic execution
    addNagSuppressions(this.service.taskDefinition.executionRole!, [
      {
        id: 'AwsSolutions-IAM4',
        reason: 'Task execution role uses standard AWS managed policy for ECS execution which provides minimal required permissions for ECR and CloudWatch Logs',
        appliesTo: ['Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy']
      },
      {
        id: 'AwsSolutions-IAM5',
        reason: 'ECS task execution role requires wildcard permissions for ECR and CloudWatch Logs as resource names are dynamic during container execution',
        appliesTo: ['Resource::*']
      }
    ]);

    // Suppress CDK Nag for ECS Task Definition environment variables - using secrets for sensitive data
    addNagSuppressions(this.service.taskDefinition, [
      {
        id: 'AwsSolutions-ECS2',
        reason: 'Environment variables used are non-sensitive configuration values (NODE_ENV, PORT, etc). Sensitive values like LLM_MODEL and LLM_PROVIDER are moved to Parameter Store secrets'
      },
      {
        id: 'AwsSolutions-IAM5',
        reason: 'ECS task execution role requires wildcard permissions for ECR and CloudWatch Logs as resource names are dynamic during container execution',
        appliesTo: ['Resource::*']
      }
    ]);

    // Suppress CDK Nag for ALB security group - CloudFront access is intentional and secure
    addNagSuppressions(albSecurityGroup, [
      {
        id: 'AwsSolutions-EC23',
        reason: 'ALB security group allows access from CloudFront managed prefix list, which is a secure and recommended pattern for CloudFront origins'
      }
    ]);

    // Configure health check
    this.service.targetGroup.configureHealthCheck({
      path: '/health',
      healthyHttpCodes: '200',
      interval: cdk.Duration.seconds(30),
      timeout: cdk.Duration.seconds(5),
      healthyThresholdCount: 2,
      unhealthyThresholdCount: 3,
    });

    // Configure auto-scaling
    const scalableTarget = this.service.service.autoScaleTaskCount({
      minCapacity: 1,
      maxCapacity: 10,
    });

    scalableTarget.scaleOnCpuUtilization('CpuScaling', {
      targetUtilizationPercent: 70,
      scaleInCooldown: cdk.Duration.minutes(5),
      scaleOutCooldown: cdk.Duration.minutes(2),
    });

    scalableTarget.scaleOnMemoryUtilization('MemoryScaling', {
      targetUtilizationPercent: 80,
      scaleInCooldown: cdk.Duration.minutes(5),
      scaleOutCooldown: cdk.Duration.minutes(2),
    });

    // Store ALB information in Parameter Store for CloudFront integration
    new ssm.StringParameter(this, 'LoadBalancerDnsParameter', {
      parameterName: `/group-chat-ai/${environment}/alb-dns`,
      stringValue: this.service.loadBalancer.loadBalancerDnsName,
      description: `ALB DNS name for Group Chat AI ${environment} environment`,
      tier: ssm.ParameterTier.STANDARD,
    });

    new ssm.StringParameter(this, 'LoadBalancerUrlParameter', {
      parameterName: `/group-chat-ai/${environment}/alb-url`,
      stringValue: `http://${this.service.loadBalancer.loadBalancerDnsName}`,
      description: `ALB URL for Group Chat AI ${environment} environment`,
      tier: ssm.ParameterTier.STANDARD,
    });

    // Output important values
    new cdk.CfnOutput(this, 'LoadBalancerDNS', {
      value: this.service.loadBalancer.loadBalancerDnsName,
      description: 'DNS name of the load balancer',
      exportName: `GroupChatAI-ALB-DNS-${environment}`,
    });

    new cdk.CfnOutput(this, 'LoadBalancerUrl', {
      value: `http://${this.service.loadBalancer.loadBalancerDnsName}`,
      description: 'Application Load Balancer URL',
      exportName: `GroupChatAI-ALB-URL-${environment}`,
    });

    new cdk.CfnOutput(this, 'ClusterName', {
      value: this.cluster.clusterName,
      description: 'ECS Cluster name',
    });

    new cdk.CfnOutput(this, 'ServiceName', {
      value: this.service.service.serviceName,
      description: 'ECS Service name',
    });

    new cdk.CfnOutput(this, 'CloudFrontPrefixListId', {
      value: cloudFrontPrefixListId,
      description: 'CloudFront managed prefix list ID for this region',
      exportName: `GroupChatAI-CloudFront-PrefixList-${environment}`,
    });

    // Cognito outputs
    new cdk.CfnOutput(this, 'UserPoolId', {
      value: this.userPool.userPoolId,
      description: 'Cognito User Pool ID',
      exportName: `GroupChatAI-UserPoolId-${environment}`,
    });

    new cdk.CfnOutput(this, 'UserPoolClientId', {
      value: this.userPoolClient.userPoolClientId,
      description: 'Cognito User Pool Client ID',
      exportName: `GroupChatAI-UserPoolClientId-${environment}`,
    });

    new cdk.CfnOutput(this, 'UserPoolDomain', {
      value: this.userPoolDomain.domainName,
      description: 'Cognito User Pool Domain',
      exportName: `GroupChatAI-UserPoolDomain-${environment}`,
    });

    new cdk.CfnOutput(this, 'CognitoIssuer', {
      value: `https://cognito-idp.${this.region}.amazonaws.com/${this.userPool.userPoolId}`,
      description: 'Cognito OIDC Issuer URL',
      exportName: `GroupChatAI-CognitoIssuer-${environment}`,
    });

    new cdk.CfnOutput(this, 'UserSessionsTableName', {
      value: this.userSessionsTable.tableName,
      description: 'DynamoDB User Sessions Table Name',
      exportName: `GroupChatAI-UserSessionsTable-${environment}`,
    });

    // Store Cognito configuration in Parameter Store
    new ssm.StringParameter(this, 'CognitoUserPoolIdParameter', {
      parameterName: `/group-chat-ai/${environment}/cognito-user-pool-id`,
      stringValue: this.userPool.userPoolId,
      description: `Cognito User Pool ID for Group Chat AI ${environment} environment`,
      tier: ssm.ParameterTier.STANDARD,
    });

    new ssm.StringParameter(this, 'CognitoUserPoolClientIdParameter', {
      parameterName: `/group-chat-ai/${environment}/cognito-user-pool-client-id`,
      stringValue: this.userPoolClient.userPoolClientId,
      description: `Cognito User Pool Client ID for GroupChatAI ${environment} environment`,
      tier: ssm.ParameterTier.STANDARD,
    });

    new ssm.StringParameter(this, 'CognitoUserPoolDomainParameter', {
      parameterName: `/group-chat-ai/${environment}/cognito-user-pool-domain`,
      stringValue: this.userPoolDomain.domainName,
      description: `Cognito User Pool Domain for GroupChatAI ${environment} environment`,
      tier: ssm.ParameterTier.STANDARD,
    });

    new ssm.StringParameter(this, 'CognitoIssuerParameter', {
      parameterName: `/group-chat-ai/${environment}/cognito-issuer`,
      stringValue: `https://cognito-idp.${this.region}.amazonaws.com/${this.userPool.userPoolId}`,
      description: `Cognito OIDC Issuer URL for GroupChatAI ${environment} environment`,
      tier: ssm.ParameterTier.STANDARD,
    });

    // Apply stack-level NAG suppressions for file storage IAM wildcards
    // These must be applied at the stack level because the DefaultPolicy is auto-generated
    addNagSuppressions(this, [
      {
        id: 'AwsSolutions-IAM5',
        reason: 'Full access to file metadata table and index - GSI requires wildcard access pattern for query operations',
        appliesTo: ['Resource::<FileMetadataTableE69EBE66.Arn>/index/*']
      },
      {
        id: 'AwsSolutions-IAM5',
        reason: 'S3 bucket access required for file upload functionality - wildcard needed for user-generated file paths within the dedicated file storage bucket',
        appliesTo: ['Resource::<FileStorageBucket10E371B0.Arn>/*']
      }
    ]);
  }
}
