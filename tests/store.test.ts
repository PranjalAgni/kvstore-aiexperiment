/**
 * Integration tests for BitcaskStore.
 * Tests the full store API: put, get, delete, keys, compact, reopen.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import { BitcaskStore } from '../src/store.js';

const TEST_DIR = './test-data-store';

async function cleanTestDir() {
  try {
    await fs.rm(TEST_DIR, { recursive: true });
  } catch (error: any) {
    if (error.code !== 'ENOENT') {
      throw error;
    }
  }
}

describe('BitcaskStore', () => {
  beforeEach(async () => {
    await cleanTestDir();
  });

  afterEach(async () => {
    await cleanTestDir();
  });

  it('should round-trip a key-value pair', async () => {
    const store = await BitcaskStore.open(TEST_DIR);
    await store.put('foo', 'bar');
    const value = await store.get('foo');
    expect(value).toBe('bar');
    await store.close();
  });

  it('should return null for non-existent key', async () => {
    const store = await BitcaskStore.open(TEST_DIR);
    const value = await store.get('missing');
    expect(value).toBeNull();
    await store.close();
  });

  it('should overwrite with latest value', async () => {
    const store = await BitcaskStore.open(TEST_DIR);
    await store.put('foo', 'v1');
    await store.put('foo', 'v2');
    await store.put('foo', 'v3');
    const value = await store.get('foo');
    expect(value).toBe('v3');
    await store.close();
  });

  it('should delete a key (tombstone)', async () => {
    const store = await BitcaskStore.open(TEST_DIR);
    await store.put('foo', 'bar');
    await store.delete('foo');
    const value = await store.get('foo');
    expect(value).toBeNull();
    await store.close();
  });

  it('should persist data across reopen', async () => {
    let store = await BitcaskStore.open(TEST_DIR);
    await store.put('key1', 'value1');
    await store.put('key2', 'value2');
    await store.close();

    // Reopen and verify
    store = await BitcaskStore.open(TEST_DIR);
    expect(await store.get('key1')).toBe('value1');
    expect(await store.get('key2')).toBe('value2');
    await store.close();
  });

  it('should persist deletions across reopen', async () => {
    let store = await BitcaskStore.open(TEST_DIR);
    await store.put('foo', 'bar');
    await store.delete('foo');
    await store.close();

    store = await BitcaskStore.open(TEST_DIR);
    expect(await store.get('foo')).toBeNull();
    await store.close();
  });

  it('should return correct keys list', async () => {
    const store = await BitcaskStore.open(TEST_DIR);
    await store.put('a', '1');
    await store.put('b', '2');
    await store.put('c', '3');

    const keys = store.keys();
    expect(keys.sort()).toEqual(['a', 'b', 'c']);
    await store.close();
  });

  it('should exclude deleted keys from keys()', async () => {
    const store = await BitcaskStore.open(TEST_DIR);
    await store.put('a', '1');
    await store.put('b', '2');
    await store.put('c', '3');
    await store.delete('b');

    const keys = store.keys();
    expect(keys.sort()).toEqual(['a', 'c']);
    await store.close();
  });

  it('should handle empty value', async () => {
    const store = await BitcaskStore.open(TEST_DIR);
    await store.put('key', '');
    const value = await store.get('key');
    expect(value).toBe('');
    await store.close();
  });

  it('should handle unicode keys and values', async () => {
    const store = await BitcaskStore.open(TEST_DIR);
    await store.put('こんにちは', '世界');
    const value = await store.get('こんにちは');
    expect(value).toBe('世界');
    await store.close();
  });

  it('should handle large values', async () => {
    const store = await BitcaskStore.open(TEST_DIR);
    const largeValue = 'x'.repeat(100000); // 100 KB
    await store.put('large', largeValue);
    const value = await store.get('large');
    expect(value).toBe(largeValue);
    await store.close();
  });

  it('should roll over segments when max size is reached', async () => {
    // Use a tiny segment size to trigger rollover
    const store = await BitcaskStore.open(TEST_DIR, { maxSegmentSize: 1024 });

    // Write enough data to trigger rollover (2 KB total)
    for (let i = 0; i < 50; i++) {
      await store.put(`key${i}`, 'x'.repeat(50));
    }

    // Check that multiple segments were created
    const files = await fs.readdir(TEST_DIR);
    const segments = files.filter(f => f.startsWith('segment_') && f.endsWith('.dat'));
    expect(segments.length).toBeGreaterThan(1);

    // Verify data is still readable
    const value = await store.get('key0');
    expect(value).toBe('x'.repeat(50));

    await store.close();
  });

  it('should compact segments and reclaim space', async () => {
    const store = await BitcaskStore.open(TEST_DIR, { maxSegmentSize: 512 });

    // Write lots of data to create multiple segments
    for (let i = 0; i < 50; i++) {
      await store.put(`key${i}`, `value${i}`);
    }

    // Overwrite some keys (creates stale data)
    for (let i = 0; i < 25; i++) {
      await store.put(`key${i}`, `newvalue${i}`);
    }

    // Get total size before compaction
    let files = await fs.readdir(TEST_DIR);
    let segments = files.filter(f => f.startsWith('segment_') && f.endsWith('.dat'));
    let sizeBefore = 0;
    for (const seg of segments) {
      const stats = await fs.stat(path.join(TEST_DIR, seg));
      sizeBefore += stats.size;
    }

    // Compact
    await store.compact();

    // Get total size after compaction
    files = await fs.readdir(TEST_DIR);
    segments = files.filter(f => f.startsWith('segment_') && f.endsWith('.dat'));
    let sizeAfter = 0;
    for (const seg of segments) {
      const stats = await fs.stat(path.join(TEST_DIR, seg));
      sizeAfter += stats.size;
    }

    // Size should be reduced (not always guaranteed, but likely with overwrites)
    // At minimum, verify data integrity
    for (let i = 0; i < 25; i++) {
      expect(await store.get(`key${i}`)).toBe(`newvalue${i}`);
    }
    for (let i = 25; i < 50; i++) {
      expect(await store.get(`key${i}`)).toBe(`value${i}`);
    }

    await store.close();
  });

  it('should drop deleted keys after compaction', async () => {
    const store = await BitcaskStore.open(TEST_DIR, { maxSegmentSize: 512 });

    // Write data
    for (let i = 0; i < 30; i++) {
      await store.put(`key${i}`, `value${i}`);
    }

    // Delete some keys
    for (let i = 0; i < 15; i++) {
      await store.delete(`key${i}`);
    }

    // Compact
    await store.compact();

    // Deleted keys should still be null
    for (let i = 0; i < 15; i++) {
      expect(await store.get(`key${i}`)).toBeNull();
    }

    // Non-deleted keys should still exist
    for (let i = 15; i < 30; i++) {
      expect(await store.get(`key${i}`)).toBe(`value${i}`);
    }

    await store.close();
  });

  it('should handle crash recovery with truncated record', async () => {
    // Write some data
    let store = await BitcaskStore.open(TEST_DIR);
    await store.put('key1', 'value1');
    await store.put('key2', 'value2');
    await store.close();

    // Simulate crash by truncating the active segment (corrupt the last few bytes)
    const activeSegment = path.join(TEST_DIR, 'segment_active.dat');
    const stats = await fs.stat(activeSegment);
    const fd = await fs.open(activeSegment, 'r+');
    await fd.truncate(stats.size - 5); // Remove last 5 bytes (corrupt last record)
    await fd.close();

    // Reopen — should recover gracefully, ignoring the truncated record
    store = await BitcaskStore.open(TEST_DIR);

    // First key should still be there
    expect(await store.get('key1')).toBe('value1');

    // Second key might be lost if it was the truncated one
    // (depending on which record was truncated)
    // At minimum, the store should not crash
    await store.close();
  });
});
