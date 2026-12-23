// Copyright 2025 Amazon.com, Inc. or its affiliates.
// SPDX-License-Identifier: MIT-0

import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBClient, PutItemCommand } from '@aws-sdk/client-dynamodb';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import { ValidationException } from '@group-chat-ai/shared';
import { MAX_UPLOAD_BYTES } from '../../utils/fileUpload';

// Fake static credentials so URL signing works offline; nothing here calls AWS.
process.env.AWS_ACCESS_KEY_ID = 'AKIDEXAMPLE';
process.env.AWS_SECRET_ACCESS_KEY = 'example-secret';
process.env.FILE_STORAGE_BUCKET = 'test-bucket';
process.env.FILE_METADATA_TABLE = 'test-table';

// Imported after the environment is set because the constructor reads it.
// eslint-disable-next-line import/first
import { FileStorageService } from '../../services/FileStorageService';

// The shared test setup auto-mocks the S3 SDK; these tests need the real one.
jest.mock('@aws-sdk/client-s3', () => jest.requireActual('@aws-sdk/client-s3'));

// uuid ships ES modules only, which this Jest setup does not transform.
jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));

const ddbMock = mockClient(DynamoDBClient);
const PDF = 'application/pdf';

beforeEach(() => {
  ddbMock.reset();
  ddbMock.on(PutItemCommand).resolves({});
});

describe('FileStorageService.generateUploadUrl', () => {
  const service = () => new FileStorageService();

  it('signs content length, content type and the pending tag, and keeps the name out of the key', async () => {
    const result = await service().generateUploadUrl('session-1', '../../evil name.pdf', PDF, 1234);

    expect(result.s3Key).toMatch(/^sessions\/session-1\/files\/[0-9a-f-]{36}\/upload\.pdf$/);
    expect(result.s3Key).not.toContain('evil');

    const url = new URL(result.uploadUrl);
    const signed = (url.searchParams.get('X-Amz-SignedHeaders') ?? '').split(';');
    expect(signed).toEqual(expect.arrayContaining(['content-length', 'content-type', 'host']));
    expect(url.searchParams.get('x-amz-tagging')).toBe('upload=pending');
    // No checksum of an empty body may be baked into the URL.
    expect(url.searchParams.get('x-amz-checksum-crc32')).toBeNull();
  });

  it('stores the sanitized display name in the metadata', async () => {
    await service().generateUploadUrl('session-1', '../../evil name.pdf', PDF, 1234);

    const item = unmarshall(ddbMock.commandCalls(PutItemCommand)[0].args[0].input.Item!);
    expect(item.fileName).toBe('evil name.pdf');
    expect(item.fileSize).toBe(1234);
  });

  it.each([
    ['unsupported type', 'image/png', 10],
    ['zero size', PDF, 0],
    ['negative size', PDF, -5],
    ['fractional size', PDF, 1.5],
    ['NaN size', PDF, NaN],
    ['over the limit', PDF, MAX_UPLOAD_BYTES + 1],
  ])('refuses %s without signing or saving anything', async (_label, type, size) => {
    await expect(service().generateUploadUrl('session-1', 'a.pdf', type, size)).rejects.toBeInstanceOf(
      ValidationException
    );
    expect(ddbMock.commandCalls(PutItemCommand)).toHaveLength(0);
  });

  it('accepts a file of exactly the maximum size', async () => {
    const result = await service().generateUploadUrl('session-1', 'a.pdf', PDF, MAX_UPLOAD_BYTES);
    expect(result.uploadUrl).toContain('X-Amz-Signature');
  });
});

