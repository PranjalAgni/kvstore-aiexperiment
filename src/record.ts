/**
 * Binary record encoding and decoding for Bitcask log-structured storage.
 *
 * Record format (18-byte header + key + value):
 * - CRC32 (4 bytes, LE): checksum of all subsequent fields
 * - Timestamp (8 bytes, LE): Unix timestamp in milliseconds
 * - KeySize (2 bytes, LE): byte length of key (max 65535)
 * - ValueSize (4 bytes, signed LE): byte length of value, or -1 for tombstones
 * - Key bytes (variable)
 * - Value bytes (variable, omitted for tombstones)
 *
 * See DDIA Chapter 3 on log-structured storage.
 */

import CRC32 from 'crc-32';

export const HEADER_SIZE = 18; // CRC32 (4) + Timestamp (8) + KeySize (2) + ValueSize (4)
export const TOMBSTONE_VALUE_SIZE = -1;

export interface RecordHeader {
  crc: number;
  timestamp: number;
  keySize: number;
  valueSize: number;
}

export interface DecodedRecord {
  key: string;
  value: string | null; // null for tombstones
  timestamp: number;
  valuePos: number; // byte offset where value starts in the buffer
  recordSize: number; // total size of this record
}

/**
 * Encode a key-value pair into a binary record.
 * Appends to the log — sequential write for performance (DDIA §3.1).
 */
export function encodeRecord(key: string, value: string, timestamp: number = Date.now()): Buffer {
  const keyBuf = Buffer.from(key, 'utf-8');
  const valueBuf = Buffer.from(value, 'utf-8');

  if (keyBuf.length > 0xFFFF) {
    throw new Error(`Key too large: ${keyBuf.length} bytes (max 65535)`);
  }
  if (valueBuf.length > 0x7FFFFFFF) {
    throw new Error(`Value too large: ${valueBuf.length} bytes (max 2147483647)`);
  }

  const recordSize = HEADER_SIZE + keyBuf.length + valueBuf.length;
  const buffer = Buffer.allocUnsafe(recordSize);

  // Reserve space for CRC at the beginning
  let offset = 4;

  // Write timestamp (8 bytes, LE)
  buffer.writeBigUInt64LE(BigInt(timestamp), offset);
  offset += 8;

  // Write key size (2 bytes, LE)
  buffer.writeUInt16LE(keyBuf.length, offset);
  offset += 2;

  // Write value size (4 bytes, signed LE)
  buffer.writeInt32LE(valueBuf.length, offset);
  offset += 4;

  // Write key bytes
  keyBuf.copy(buffer, offset);
  offset += keyBuf.length;

  // Write value bytes
  valueBuf.copy(buffer, offset);

  // Compute CRC32 over everything except the CRC field itself
  const crc = CRC32.buf(buffer.subarray(4));
  buffer.writeInt32LE(crc, 0);

  return buffer;
}

/**
 * Encode a tombstone record (delete marker).
 * ValueSize = -1 indicates deletion; no value bytes follow.
 */
export function encodeTombstone(key: string, timestamp: number = Date.now()): Buffer {
  const keyBuf = Buffer.from(key, 'utf-8');

  if (keyBuf.length > 0xFFFF) {
    throw new Error(`Key too large: ${keyBuf.length} bytes (max 65535)`);
  }

  const recordSize = HEADER_SIZE + keyBuf.length;
  const buffer = Buffer.allocUnsafe(recordSize);

  let offset = 4;

  buffer.writeBigUInt64LE(BigInt(timestamp), offset);
  offset += 8;

  buffer.writeUInt16LE(keyBuf.length, offset);
  offset += 2;

  // Tombstone marker: valueSize = -1
  buffer.writeInt32LE(TOMBSTONE_VALUE_SIZE, offset);
  offset += 4;

  keyBuf.copy(buffer, offset);

  const crc = CRC32.buf(buffer.subarray(4));
  buffer.writeInt32LE(crc, 0);

  return buffer;
}

/**
 * Decode the 18-byte header from a buffer.
 * Does NOT validate CRC — use validateCRC separately.
 */
export function decodeRecordHeader(buffer: Buffer, offset: number = 0): RecordHeader {
  if (buffer.length - offset < HEADER_SIZE) {
    throw new Error(`Insufficient data for header: need ${HEADER_SIZE} bytes, have ${buffer.length - offset}`);
  }

  const crc = buffer.readInt32LE(offset);
  const timestamp = Number(buffer.readBigUInt64LE(offset + 4));
  const keySize = buffer.readUInt16LE(offset + 12);
  const valueSize = buffer.readInt32LE(offset + 14);

  return { crc, timestamp, keySize, valueSize };
}

/**
 * Decode a complete record from a buffer.
 * Validates CRC and throws if corrupt.
 * Returns null for tombstones.
 */
export function decodeRecord(buffer: Buffer, offset: number = 0): DecodedRecord {
  const header = decodeRecordHeader(buffer, offset);

  const isTombstone = header.valueSize === TOMBSTONE_VALUE_SIZE;
  const recordSize = HEADER_SIZE + header.keySize + (isTombstone ? 0 : header.valueSize);

  if (buffer.length - offset < recordSize) {
    throw new Error(`Incomplete record: expected ${recordSize} bytes, have ${buffer.length - offset}`);
  }

  // Validate CRC
  const dataBuf = buffer.subarray(offset + 4, offset + recordSize);
  const computedCRC = CRC32.buf(dataBuf);

  if (computedCRC !== header.crc) {
    throw new Error(`CRC mismatch: expected ${header.crc}, computed ${computedCRC}`);
  }

  // Decode key
  const keyOffset = offset + HEADER_SIZE;
  const key = buffer.toString('utf-8', keyOffset, keyOffset + header.keySize);

  // Decode value (or null for tombstone)
  let value: string | null = null;
  const valuePos = keyOffset + header.keySize;

  if (!isTombstone) {
    value = buffer.toString('utf-8', valuePos, valuePos + header.valueSize);
  }

  return {
    key,
    value,
    timestamp: header.timestamp,
    valuePos,
    recordSize
  };
}

/**
 * Validate that a record's CRC matches its contents.
 * Used during crash recovery to detect partial writes.
 */
export function validateCRC(buffer: Buffer, offset: number = 0): boolean {
  if (buffer.length - offset < HEADER_SIZE) {
    return false;
  }

  const header = decodeRecordHeader(buffer, offset);
  const isTombstone = header.valueSize === TOMBSTONE_VALUE_SIZE;
  const recordSize = HEADER_SIZE + header.keySize + (isTombstone ? 0 : header.valueSize);

  if (buffer.length - offset < recordSize) {
    return false;
  }

  const dataBuf = buffer.subarray(offset + 4, offset + recordSize);
  const computedCRC = CRC32.buf(dataBuf);

  return computedCRC === header.crc;
}
