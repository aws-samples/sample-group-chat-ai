// Copyright 2025 Amazon.com, Inc. or its affiliates.
// SPDX-License-Identifier: MIT-0

import { mockClient } from 'aws-sdk-client-mock';
import {
  S3Client,
  HeadObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  PutObjectTaggingCommand,
} from '@aws-sdk/client-s3';
import { FileContext, FileProcessingStatus, ValidationException } from '@group-chat-ai/shared';
import {
  MAX_UPLOAD_BYTES,
  effectiveFileType,
  matchesDeclaredType,
  sanitizeFileName,
} from '../../utils/fileUpload';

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

const s3Mock = mockClient(S3Client);

const PDF = 'application/pdf';
const bytesOf = (...values: number[]) => Uint8Array.from(values);
const pdfBytes = () => Uint8Array.from(Buffer.from('%PDF-1.7\n...'));

const body = (bytes: Uint8Array) => ({ transformToByteArray: async () => bytes });

const file = (overrides: Partial<FileContext> = {}): FileContext => ({
  fileId: 'file-1',
  sessionId: 'session-1',
  fileName: 'report.pdf',
  fileType: PDF,
  fileSize: 1000,
  uploadedAt: 0,
  s3Key: 'sessions/session-1/files/file-1/upload.pdf',
  associatedPersonas: [],
  processingStatus: FileProcessingStatus.PENDING,
  tokenCount: 0,
  ...overrides,
});

beforeEach(() => {
  s3Mock.reset();
});

describe('sanitizeFileName', () => {
  it.each([
    ['../../etc/passwd', 'passwd'],
    ['C:\\Users\\me\\report.pdf', 'report.pdf'],
    ['.hidden', 'hidden'],
    ['a\u0000b\nc.txt', 'abc.txt'],
    ['we<ird>|name?.txt', 'we_ird__name_.txt'],
    ['', 'file'],
    ['...', 'file'],
  ])('cleans %j to %j', (input, expected) => {
    expect(sanitizeFileName(input)).toBe(expected);
  });

  it('keeps ordinary names, including non-ASCII letters, and caps the length', () => {
    expect(sanitizeFileName('Quarterly report (final).pdf')).toBe('Quarterly report (final).pdf');
    expect(sanitizeFileName('résumé.docx')).toBe('résumé.docx');
    expect(sanitizeFileName('x'.repeat(500)).length).toBe(100);
  });

  it('returns a placeholder for non-string input', () => {
    expect(sanitizeFileName(undefined)).toBe('file');
    expect(sanitizeFileName({})).toBe('file');
  });
});

describe('matchesDeclaredType', () => {
  it('accepts a matching signature and rejects a different one', () => {
    expect(matchesDeclaredType(pdfBytes(), PDF)).toBe(true);
    expect(matchesDeclaredType(bytesOf(0x50, 0x4b, 0x03, 0x04), PDF)).toBe(false);
    expect(
      matchesDeclaredType(
        bytesOf(0x50, 0x4b, 0x03, 0x04),
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      )
    ).toBe(true);
    expect(matchesDeclaredType(pdfBytes(), 'application/msword')).toBe(false);
    expect(
      matchesDeclaredType(bytesOf(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1), 'application/vnd.ms-excel')
    ).toBe(true);
  });

  it('accepts plain text and rejects binary content declared as text', () => {
    expect(matchesDeclaredType(Uint8Array.from(Buffer.from('a,b\n1,2\n')), 'text/csv')).toBe(true);
    expect(matchesDeclaredType(Uint8Array.from(Buffer.from('{"a":1}')), 'application/json')).toBe(true);
    expect(matchesDeclaredType(bytesOf(0x61, 0x00, 0x62), 'text/plain')).toBe(false);
    expect(matchesDeclaredType(pdfBytes(), 'text/plain')).toBe(false);
    expect(matchesDeclaredType(bytesOf(0x4d, 0x5a, 0x90), 'text/markdown')).toBe(false);
  });

  it('accepts plain CSV text sent as application/vnd.ms-excel, and still rejects other binary content', () => {
    const csv = Uint8Array.from(Buffer.from('a,b\n1,2\n'));
    const xls = 'application/vnd.ms-excel';
    expect(matchesDeclaredType(csv, xls)).toBe(true);
    expect(matchesDeclaredType(bytesOf(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1), xls)).toBe(true);
    expect(matchesDeclaredType(pdfBytes(), xls)).toBe(false);
    expect(matchesDeclaredType(bytesOf(0x61, 0x00, 0x62), xls)).toBe(false);
    expect(matchesDeclaredType(bytesOf(0x4d, 0x5a, 0x90), xls)).toBe(false);
    // The legacy Word type has no text form.
    expect(matchesDeclaredType(csv, 'application/msword')).toBe(false);
  });

  it('processes text sent as application/vnd.ms-excel as CSV and real spreadsheets as sent', () => {
    const xls = 'application/vnd.ms-excel';
    expect(effectiveFileType(Uint8Array.from(Buffer.from('a,b')), xls)).toBe('text/csv');
    expect(effectiveFileType(bytesOf(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1), xls)).toBe(xls);
    expect(effectiveFileType(pdfBytes(), PDF)).toBe(PDF);
  });

  it('rejects an unknown declared type', () => {
    expect(matchesDeclaredType(pdfBytes(), 'image/png')).toBe(false);
  });
});

describe('FileStorageService.verifyUploadedObject', () => {
  const service = () => new FileStorageService();
  const head = (overrides = {}) => ({
    ContentLength: 1000,
    ContentType: PDF,
    VersionId: 'v1',
    ...overrides,
  });

  it('accepts a matching upload and replaces the pending tag', async () => {
    s3Mock.on(HeadObjectCommand).resolves(head());
    s3Mock.on(GetObjectCommand).resolves({ Body: body(pdfBytes()) } as never);
    s3Mock.on(PutObjectTaggingCommand).resolves({});

    await expect(service().verifyUploadedObject(file())).resolves.toEqual({ versionId: 'v1', fileType: PDF });

    expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(0);
    const tagging = s3Mock.commandCalls(PutObjectTaggingCommand)[0].args[0].input;
    expect(tagging.Tagging?.TagSet).toEqual([{ Key: 'upload', Value: 'verified' }]);
    expect(tagging.VersionId).toBe('v1');
    expect(s3Mock.commandCalls(GetObjectCommand)[0].args[0].input.Range).toBe('bytes=0-4095');
  });

  it('returns the version and the CSV type for a text file declared as application/vnd.ms-excel', async () => {
    s3Mock.on(HeadObjectCommand).resolves(head({ ContentType: 'application/vnd.ms-excel', VersionId: 'v7' }));
    s3Mock.on(GetObjectCommand).resolves({ Body: body(Uint8Array.from(Buffer.from('a,b\n1,2'))) } as never);
    s3Mock.on(PutObjectTaggingCommand).resolves({});

    const result = await service().verifyUploadedObject(
      file({ fileType: 'application/vnd.ms-excel', s3Key: 'sessions/s/files/f/upload.xls' })
    );
    expect(result).toEqual({ versionId: 'v7', fileType: 'text/csv' });
    expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(0);
  });

  it('reads the object with the pinned version id', async () => {
    s3Mock.on(GetObjectCommand).resolves({
      Body: (async function* () {
        yield Uint8Array.from(Buffer.from('hello'));
      })(),
    } as never);

    const data = await service().downloadFile('some/key', 'v9');
    expect(data.toString()).toBe('hello');
    expect(s3Mock.commandCalls(GetObjectCommand)[0].args[0].input).toMatchObject({ Key: 'some/key', VersionId: 'v9' });
  });

  it('tags the verified version, not the latest one', async () => {
    s3Mock.on(HeadObjectCommand).resolves(head({ VersionId: 'v3' }));
    s3Mock.on(GetObjectCommand).resolves({ Body: body(pdfBytes()) } as never);
    s3Mock.on(PutObjectTaggingCommand).resolves({});
    await service().verifyUploadedObject(file());
    expect(s3Mock.commandCalls(PutObjectTaggingCommand)[0].args[0].input.VersionId).toBe('v3');
  });

  it.each([
    ['size differs from the declared size', head({ ContentLength: 2000 }), 1000],
    ['size is over the limit', head({ ContentLength: MAX_UPLOAD_BYTES + 1 }), MAX_UPLOAD_BYTES + 1],
    ['content type differs', head({ ContentType: 'text/plain' }), 1000],
  ])('deletes that object version and rejects when the %s', async (_label, headResult, declared) => {
    s3Mock.on(HeadObjectCommand).resolves(headResult);
    s3Mock.on(DeleteObjectCommand).resolves({});

    await expect(service().verifyUploadedObject(file({ fileSize: declared }))).rejects.toBeInstanceOf(
      ValidationException
    );

    const deletes = s3Mock.commandCalls(DeleteObjectCommand);
    expect(deletes).toHaveLength(1);
    expect(deletes[0].args[0].input).toMatchObject({ Key: file().s3Key, VersionId: 'v1' });
    expect(s3Mock.commandCalls(PutObjectTaggingCommand)).toHaveLength(0);
  });

  it('deletes and rejects when the leading bytes do not match the declared type', async () => {
    s3Mock.on(HeadObjectCommand).resolves(head());
    s3Mock.on(GetObjectCommand).resolves({ Body: body(bytesOf(0x4d, 0x5a, 0x90, 0x00)) } as never);
    s3Mock.on(DeleteObjectCommand).resolves({});

    await expect(service().verifyUploadedObject(file())).rejects.toThrow(/content does not match/);
    expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(1);
    expect(s3Mock.commandCalls(PutObjectTaggingCommand)).toHaveLength(0);
  });
});
