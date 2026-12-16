// Copyright 2025 Amazon.com, Inc. or its affiliates.
// SPDX-License-Identifier: MIT-0

import { FileChunk } from '@group-chat-ai/shared';
import { createLogger } from '../config/logger';
import { PDFParse } from 'pdf-parse';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { XMLParser } from 'fast-xml-parser';
import WordExtractor from 'word-extractor';

const logger = createLogger();

export interface ProcessedFileResult {
  extractedText: string;
  chunks: FileChunk[];
  tokenCount: number;
}

export class FileProcessingService {
  private readonly CHUNK_SIZE = 2000; // Target tokens per chunk
  private readonly CHUNK_OVERLAP = 200; // Overlap tokens between chunks
  private readonly CHARS_PER_TOKEN = 4; // Rough estimate: 1 token ≈ 4 characters

  /**
   * Process a file buffer and extract text content
   */
  async processFile(
    fileBuffer: Buffer,
    fileName: string,
    mimeType: string
  ): Promise<ProcessedFileResult> {
    try {
      logger.info('Processing file', { fileName, mimeType, size: fileBuffer.length });

      let extractedText: string;

      // Extract text based on file type
      if (mimeType === 'application/pdf') {
        extractedText = await this.extractPdfText(fileBuffer);
      } else if (
        mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
        mimeType === 'application/msword'
      ) {
        extractedText = await this.extractWordText(fileBuffer, mimeType);
      } else if (
        mimeType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
        mimeType === 'application/vnd.ms-excel'
      ) {
        extractedText = await this.extractExcelText(fileBuffer);
      } else if (mimeType === 'text/csv') {
        extractedText = await this.extractCsvText(fileBuffer);
      } else if (mimeType === 'application/json') {
        extractedText = await this.extractJsonText(fileBuffer);
      } else if (mimeType.startsWith('text/')) {
        extractedText = fileBuffer.toString('utf-8');
      } else {
        throw new Error(`Unsupported file type: ${mimeType}`);
      }

      // Clean and normalize text
      extractedText = this.cleanText(extractedText);

      // Chunk the text
      const chunks = this.chunkText(extractedText);

      // Calculate total token count
      const tokenCount = chunks.reduce((sum, chunk) => sum + chunk.tokenCount, 0);

      logger.info('File processing complete', {
        fileName,
        extractedTextLength: extractedText.length,
        chunksCount: chunks.length,
        tokenCount,
      });

      return {
        extractedText,
        chunks,
        tokenCount,
      };
    } catch (error) {
      logger.error('Error processing file', {
        fileName,
        mimeType,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  /**
   * Extract text from PDF file
   */
  private async extractPdfText(buffer: Buffer): Promise<string> {
    try {
      // pdf-parse v2: class-based API. Copy into a plain Uint8Array (v2's types
      // reject Node's Buffer) and always release the parser's pdf.js resources.
      const parser = new PDFParse({ data: new Uint8Array(buffer) });
      try {
        const result = await parser.getText();
        return result.text;
      } finally {
        await parser.destroy();
      }
    } catch (error) {
      logger.error('Error extracting PDF text', {
        error: error instanceof Error ? error.message : String(error),
      });
      throw new Error('Failed to extract text from PDF file');
    }
  }

  /**
   * Extract text from Word document (.docx or .doc)
   */
  private async extractWordText(buffer: Buffer, mimeType: string): Promise<string> {
    try {
      // .docx files are ZIP archives containing XML
      if (mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
        // Convert Buffer to ArrayBuffer for JSZip
        const arrayBuffer = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
        const zip = await JSZip.loadAsync(arrayBuffer);
        const documentXml = await zip.file('word/document.xml')?.async('text');

        if (!documentXml) {
          throw new Error('Invalid .docx file: missing document.xml');
        }

        // Parse XML and extract text content
        const parser = new XMLParser({
          ignoreAttributes: true,
          ignoreDeclaration: true,
        });

        const doc = parser.parse(documentXml);

        // Navigate the Word document structure to extract text
        // Word documents store text in w:t elements within paragraphs
        let text = '';
        const extractTextRecursive = (value: unknown): void => {
          if (typeof value === 'string') {
            text += value + ' ';
          } else if (Array.isArray(value)) {
            value.forEach(item => extractTextRecursive(item));
          } else if (value && typeof value === 'object') {
            const obj = value as Record<string, unknown>;
            // Check for text nodes
            if (obj['w:t']) {
              text += obj['w:t'] + ' ';
            }
            // Check for paragraph breaks
            if (obj['w:p']) {
              extractTextRecursive(obj['w:p']);
              text += '\n';
            }
            // Recursively process all properties
            Object.values(obj).forEach(child => extractTextRecursive(child));
          }
        };

        extractTextRecursive(doc);
        return text;
      } else if (mimeType === 'application/msword') {
        // .doc files (legacy binary format)
        const extractor = new WordExtractor();
        const extracted = await extractor.extract(buffer);
        return extracted.getBody();
      } else {
        throw new Error(`Unsupported Word document type: ${mimeType}`);
      }
    } catch (error) {
      logger.error('Error extracting Word document text', {
        error: error instanceof Error ? error.message : String(error),
      });
      throw new Error('Failed to extract text from Word document');
    }
  }

  /**
   * Extract text from Excel file
   */
  private async extractExcelText(buffer: Buffer): Promise<string> {
    try {
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
      let text = '';

      workbook.eachSheet((worksheet) => {
        text += `\n\n--- Sheet: ${worksheet.name} ---\n\n`;
        worksheet.eachRow({ includeEmpty: false }, (row) => {
          // row.values is 1-indexed (index 0 is always empty); drop it, then
          // flatten each cell to plain text (tab-separated, matching the prior
          // sheet_to_txt output shape).
          const cells = (row.values as unknown[]).slice(1).map((v) => this.cellToText(v));
          text += cells.join('\t') + '\n';
        });
      });

      return text;
    } catch (error) {
      logger.error('Error extracting Excel text', {
        error: error instanceof Error ? error.message : String(error),
      });
      throw new Error('Failed to extract text from Excel file');
    }
  }

  /**
   * Flatten an ExcelJS cell value to plain text. Cell values may be primitives,
   * dates, or rich objects (formula results, hyperlinks, rich text), so this
   * normalizes each to a readable string.
   */
  private cellToText(value: unknown): string {
    if (value === null || value === undefined) {
      return '';
    }
    if (value instanceof Date) {
      return value.toISOString();
    }
    if (typeof value === 'object') {
      const v = value as Record<string, unknown>;
      // Formula cell: prefer the computed result.
      if ('result' in v && v.result !== undefined) {
        return this.cellToText(v.result);
      }
      // Hyperlink cell.
      if ('text' in v && typeof v.text === 'string') {
        return v.text;
      }
      // Rich text cell: concatenate the runs.
      if ('richText' in v && Array.isArray(v.richText)) {
        return (v.richText as Array<{ text?: string }>).map((r) => r.text ?? '').join('');
      }
      return '';
    }
    return String(value);
  }

  /**
   * Extract text from CSV file
   */
  private async extractCsvText(buffer: Buffer): Promise<string> {
    try {
      // CSV is already plain text; decode it directly rather than routing it
      // through a spreadsheet parser. The downstream consumer only needs the
      // flattened text content.
      return buffer.toString('utf-8');
    } catch (error) {
      logger.error('Error extracting CSV text', {
        error: error instanceof Error ? error.message : String(error),
      });
      throw new Error('Failed to extract text from CSV file');
    }
  }

  /**
   * Extract text from JSON file
   */
  private async extractJsonText(buffer: Buffer): Promise<string> {
    try {
      const jsonData = JSON.parse(buffer.toString('utf-8'));
      return JSON.stringify(jsonData, null, 2);
    } catch (error) {
      logger.error('Error extracting JSON text', {
        error: error instanceof Error ? error.message : String(error),
      });
      throw new Error('Failed to extract text from JSON file');
    }
  }

  /**
   * Clean and normalize extracted text
   */
  private cleanText(text: string): string {
    return (
      text
        // Remove excessive whitespace
        .replace(/\s+/g, ' ')
        // Remove null bytes
        .replace(/\0/g, '')
        // Trim
        .trim()
    );
  }

  /**
   * Chunk text into smaller segments with overlap
   */
  private chunkText(text: string): FileChunk[] {
    const chunks: FileChunk[] = [];
    const targetChars = this.CHUNK_SIZE * this.CHARS_PER_TOKEN;
    const overlapChars = this.CHUNK_OVERLAP * this.CHARS_PER_TOKEN;

    let startOffset = 0;
    let chunkIndex = 0;

    while (startOffset < text.length) {
      // Calculate end offset for this chunk
      let endOffset = Math.min(startOffset + targetChars, text.length);

      // Try to end at a sentence boundary if possible
      if (endOffset < text.length) {
        const sentenceEnd = text.lastIndexOf('.', endOffset);
        const paragraphEnd = text.lastIndexOf('\n', endOffset);
        const boundaryIndex = Math.max(sentenceEnd, paragraphEnd);

        if (boundaryIndex > startOffset + targetChars / 2) {
          endOffset = boundaryIndex + 1;
        }
      }

      // Extract chunk content
      const content = text.substring(startOffset, endOffset).trim();

      if (content.length > 0) {
        const tokenCount = this.estimateTokenCount(content);

        chunks.push({
          chunkId: `chunk_${chunkIndex}`,
          chunkIndex,
          content,
          tokenCount,
          startOffset,
          endOffset,
        });

        chunkIndex++;
      }

      // Move to next chunk with overlap
      startOffset = endOffset - overlapChars;

      // Ensure we make progress
      const lastChunkOffset = chunks.length > 0 ? chunks[chunks.length - 1].startOffset : -1;
      if (startOffset <= lastChunkOffset) {
        startOffset = endOffset;
      }
    }

    logger.debug('Text chunking complete', {
      totalChunks: chunks.length,
      totalTokens: chunks.reduce((sum, c) => sum + c.tokenCount, 0),
    });

    return chunks;
  }

  /**
   * Estimate token count from text
   * Using rough estimate: 1 token ≈ 4 characters
   */
  private estimateTokenCount(text: string): number {
    return Math.ceil(text.length / this.CHARS_PER_TOKEN);
  }

  /**
   * Get supported MIME types
   */
  static getSupportedMimeTypes(): string[] {
    return [
      'application/pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/msword',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.ms-excel',
      'text/csv',
      'text/plain',
      'text/markdown',
      'application/json',
    ];
  }

  /**
   * Validate file type
   */
  static isFileTypeSupported(mimeType: string): boolean {
    return this.getSupportedMimeTypes().includes(mimeType);
  }

  /**
   * Get file extension from MIME type
   */
  static getFileExtension(mimeType: string): string {
    const mimeToExt: Record<string, string> = {
      'application/pdf': '.pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
      'application/msword': '.doc',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
      'application/vnd.ms-excel': '.xls',
      'text/csv': '.csv',
      'text/plain': '.txt',
      'text/markdown': '.md',
      'application/json': '.json',
    };

    return mimeToExt[mimeType] || '';
  }
}
