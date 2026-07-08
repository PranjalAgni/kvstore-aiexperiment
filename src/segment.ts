/**
 * Segment file abstraction for Bitcask log-structured storage.
 *
 * A segment is an append-only file containing a sequence of records.
 * The active segment accepts new writes; closed segments are immutable.
 *
 * Key operations:
 * - append(buffer) → offset: Append a record to the segment
 * - readValue(pos, size) → Buffer: Read value bytes at a given position
 * - scanRecords(callback): Iterate all records for recovery/compaction
 * - close(), sync(): Ensure durability
 *
 * Crash recovery: scanRecords stops cleanly at CRC errors or truncated records.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { decodeRecordHeader, HEADER_SIZE, validateCRC, TOMBSTONE_VALUE_SIZE } from './record.js';

export interface ScanCallback {
  (key: string, timestamp: number, valuePos: number, valueSize: number): void;
}

/**
 * Segment represents a single log file on disk.
 * Supports appending records and reading values at known positions.
 */
export class Segment {
  private fileHandle: fs.FileHandle | null = null;
  private writePosition: number = 0;
  public readonly filePath: string;
  public readonly fileId: string;

  constructor(filePath: string) {
    this.filePath = filePath;
    this.fileId = path.basename(filePath);
  }

  /**
   * Open the segment file for writing (append mode).
   * Creates the file if it doesn't exist.
   */
  async open(): Promise<void> {
    if (this.fileHandle !== null) {
      throw new Error(`Segment ${this.fileId} is already open`);
    }

    // Open with append flag, create if doesn't exist
    this.fileHandle = await fs.open(this.filePath, 'a+');

    // Get current file size to track write position
    const stats = await fs.stat(this.filePath);
    this.writePosition = stats.size;
  }

  /**
   * Append a record buffer to the segment.
   * Returns the byte offset where the record was written.
   *
   * Sequential appends = fast writes (DDIA §3.1).
   */
  async append(recordBuffer: Buffer): Promise<number> {
    if (this.fileHandle === null) {
      throw new Error(`Segment ${this.fileId} is not open`);
    }

    const offset = this.writePosition;

    // Write the record using stored file handle
    await this.fileHandle.write(recordBuffer, 0, recordBuffer.length, offset);

    this.writePosition += recordBuffer.length;
    return offset;
  }

  /**
   * Read value bytes from a specific position in the segment.
   * Used for get() operations — direct seek to value location (O(1) disk seek).
   */
  async readValue(valuePos: number, valueSize: number): Promise<Buffer> {
    if (valueSize < 0) {
      throw new Error(`Cannot read negative size: ${valueSize}`);
    }

    if (valueSize === 0) {
      return Buffer.alloc(0);
    }

    const buffer = Buffer.allocUnsafe(valueSize);
    const fileHandle = await fs.open(this.filePath, 'r');
    const result = await fileHandle.read(buffer, 0, valueSize, valuePos);
    await fileHandle.close();

    if (result.bytesRead !== valueSize) {
      throw new Error(`Short read: expected ${valueSize} bytes, got ${result.bytesRead}`);
    }

    return buffer;
  }

  /**
   * Scan all records in the segment sequentially.
   * Calls the callback for each valid record: (key, timestamp, valuePos, valueSize).
   *
   * CRASH RECOVERY: Stops cleanly at the first CRC error or truncated record.
   * This handles partial writes from crashes (DDIA §3.1 durability).
   */
  async scanRecords(callback: ScanCallback): Promise<void> {
    const stats = await fs.stat(this.filePath);
    const fileSize = stats.size;

    if (fileSize === 0) {
      return; // Empty segment
    }

    // Read entire file into memory for scanning (acceptable for 64 MB segments)
    const fd = await fs.open(this.filePath, 'r');
    const buffer = Buffer.allocUnsafe(fileSize);
    await fd.read(buffer, 0, fileSize, 0);
    await fd.close();

    let offset = 0;

    while (offset < fileSize) {
      // Check if we have enough bytes for a header
      if (offset + HEADER_SIZE > fileSize) {
        // Truncated header — stop scanning (partial write from crash)
        break;
      }

      // Validate CRC before decoding
      if (!validateCRC(buffer, offset)) {
        // CRC mismatch — corrupt record, stop scanning
        break;
      }

      try {
        const header = decodeRecordHeader(buffer, offset);
        const isTombstone = header.valueSize === TOMBSTONE_VALUE_SIZE;
        const recordSize = HEADER_SIZE + header.keySize + (isTombstone ? 0 : header.valueSize);

        // Check if we have the full record
        if (offset + recordSize > fileSize) {
          // Truncated record — stop scanning
          break;
        }

        // Decode key
        const keyOffset = offset + HEADER_SIZE;
        const key = buffer.toString('utf-8', keyOffset, keyOffset + header.keySize);

        // Value position
        const valuePos = keyOffset + header.keySize;

        // Call the callback
        callback(key, header.timestamp, valuePos, header.valueSize);

        offset += recordSize;
      } catch (error) {
        // Decoding error — stop scanning
        break;
      }
    }
  }

  /**
   * Flush all pending writes to disk (fsync).
   * Called before closing a segment or on rollover.
   */
  async sync(): Promise<void> {
    if (this.fileHandle === null) {
      throw new Error(`Segment ${this.fileId} is not open`);
    }

    await this.fileHandle.sync();
  }

  /**
   * Close the segment file.
   * Flushes buffered writes and releases the file descriptor.
   */
  async close(): Promise<void> {
    if (this.fileHandle === null) {
      return; // Already closed
    }

    await this.sync();
    await this.fileHandle.close();
    this.fileHandle = null;
  }

  /**
   * Get the current size of the segment in bytes.
   */
  async size(): Promise<number> {
    const stats = await fs.stat(this.filePath);
    return stats.size;
  }

  /**
   * Check if the segment is open.
   */
  isOpen(): boolean {
    return this.fileHandle !== null;
  }
}
