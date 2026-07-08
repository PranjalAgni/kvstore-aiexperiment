/**
 * Unit tests for record encoding/decoding.
 */

import { describe, it, expect } from 'vitest';
import {
  encodeRecord,
  encodeTombstone,
  decodeRecord,
  decodeRecordHeader,
  validateCRC,
  HEADER_SIZE,
  TOMBSTONE_VALUE_SIZE
} from '../src/record.js';

describe('Record encoding/decoding', () => {
  it('should encode and decode a simple record', () => {
    const timestamp = Date.now();
    const encoded = encodeRecord('foo', 'bar', timestamp);

    const decoded = decodeRecord(encoded);
    expect(decoded.key).toBe('foo');
    expect(decoded.value).toBe('bar');
    expect(decoded.timestamp).toBe(timestamp);
  });

  it('should encode and decode a tombstone', () => {
    const timestamp = Date.now();
    const encoded = encodeTombstone('foo', timestamp);

    const decoded = decodeRecord(encoded);
    expect(decoded.key).toBe('foo');
    expect(decoded.value).toBeNull();
    expect(decoded.timestamp).toBe(timestamp);
  });

  it('should validate CRC correctly', () => {
    const encoded = encodeRecord('test', 'data');
    expect(validateCRC(encoded)).toBe(true);
  });

  it('should detect CRC mismatch on corruption', () => {
    const encoded = encodeRecord('test', 'data');

    // Corrupt a byte in the key
    encoded[HEADER_SIZE] = encoded[HEADER_SIZE] ^ 0xFF;

    expect(validateCRC(encoded)).toBe(false);
  });

  it('should decode header separately', () => {
    const timestamp = Date.now();
    const encoded = encodeRecord('foo', 'bar', timestamp);

    const header = decodeRecordHeader(encoded);
    expect(header.timestamp).toBe(timestamp);
    expect(header.keySize).toBe(3);
    expect(header.valueSize).toBe(3);
  });

  it('should handle empty value', () => {
    const encoded = encodeRecord('key', '');
    const decoded = decodeRecord(encoded);
    expect(decoded.key).toBe('key');
    expect(decoded.value).toBe('');
  });

  it('should handle unicode keys and values', () => {
    const encoded = encodeRecord('こんにちは', '世界');
    const decoded = decodeRecord(encoded);
    expect(decoded.key).toBe('こんにちは');
    expect(decoded.value).toBe('世界');
  });

  it('should handle large values', () => {
    const largeValue = 'x'.repeat(10000);
    const encoded = encodeRecord('big', largeValue);
    const decoded = decodeRecord(encoded);
    expect(decoded.key).toBe('big');
    expect(decoded.value).toBe(largeValue);
  });

  it('should throw on key too large', () => {
    const hugeKey = 'x'.repeat(100000); // > 65535 bytes
    expect(() => encodeRecord(hugeKey, 'value')).toThrow('Key too large');
  });

  it('should compute correct record size', () => {
    const encoded = encodeRecord('foo', 'bar');
    const decoded = decodeRecord(encoded);

    // Header (18) + key (3) + value (3) = 24 bytes
    expect(decoded.recordSize).toBe(24);
    expect(encoded.length).toBe(24);
  });

  it('should compute correct tombstone size', () => {
    const encoded = encodeTombstone('foo');

    // Header (18) + key (3) + no value = 21 bytes
    expect(encoded.length).toBe(21);
  });

  it('should detect truncated record', () => {
    const encoded = encodeRecord('test', 'data');
    const truncated = encoded.subarray(0, encoded.length - 5);

    expect(() => decodeRecord(truncated)).toThrow('Incomplete record');
  });

  it('should detect truncated header', () => {
    const encoded = encodeRecord('test', 'data');
    const truncated = encoded.subarray(0, 10); // Less than HEADER_SIZE

    expect(() => decodeRecordHeader(truncated)).toThrow('Insufficient data for header');
  });
});
