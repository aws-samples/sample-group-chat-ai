// Copyright 2025 Amazon.com, Inc. or its affiliates.
// SPDX-License-Identifier: MIT-0

/** Largest upload accepted, enforced when signing and re-checked after upload. */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // 25MB

/** Bytes read from the start of an uploaded object for the content check. */
export const SIGNATURE_BYTES = 4096;

const MAX_DISPLAY_NAME_LENGTH = 100;

/**
 * Reduce a client-supplied file name to a safe display name: no path parts,
 * control characters or leading dots, and only a conservative character set.
 * The result is for display only; object keys never contain it.
 */
export function sanitizeFileName(name: unknown): string {
  const base = (typeof name === 'string' ? name : '').split(/[\\/]/).pop() ?? '';
  const cleaned = base
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[^\p{L}\p{N}._() -]/gu, '_')
    .replace(/^[.\s]+/, '')
    .trim();
  const truncated = cleaned.slice(0, MAX_DISPLAY_NAME_LENGTH);
  return truncated || 'file';
}

const OLE_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const ZIP_SIGNATURE = [0x50, 0x4b, 0x03, 0x04];
const PDF_SIGNATURE = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-

const startsWith = (bytes: Uint8Array, signature: number[]): boolean =>
  signature.every((byte, i) => bytes[i] === byte);

/**
 * Check the leading bytes of an uploaded object against the declared type.
 * Binary formats must carry their signature. Text formats must contain no NUL
 * byte and must not look like a binary container.
 */
export function matchesDeclaredType(bytes: Uint8Array, mimeType: string): boolean {
  switch (mimeType) {
    case 'application/pdf':
      return startsWith(bytes, PDF_SIGNATURE);
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
    case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':
      return startsWith(bytes, ZIP_SIGNATURE);
    case 'application/msword':
    case 'application/vnd.ms-excel':
      return startsWith(bytes, OLE_SIGNATURE);
    case 'text/csv':
    case 'text/plain':
    case 'text/markdown':
    case 'application/json':
      return (
        !bytes.includes(0) &&
        !startsWith(bytes, PDF_SIGNATURE) &&
        !startsWith(bytes, ZIP_SIGNATURE) &&
        !startsWith(bytes, OLE_SIGNATURE) &&
        !(bytes[0] === 0x4d && bytes[1] === 0x5a) && // MZ (Windows executable)
        !startsWith(bytes, [0x7f, 0x45, 0x4c, 0x46]) // ELF
      );
    default:
      return false;
  }
}
