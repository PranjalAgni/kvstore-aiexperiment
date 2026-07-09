/**
 * ADVERSARIAL TESTS: Attempt to break the Bitcask KV store implementation.
 *
 * These tests probe edge cases, race conditions, and correctness issues
 * that the basic tests may not cover. Goal: find bugs, not rubber-stamp.
 *
 * High-risk areas under scrutiny:
 * 1. Compaction correctness (stale value resurrection)
 * 2. Crash recovery (CRC errors, truncation)
 * 3. Segment rollover atomicity
 * 4. Tombstone handling across reopen and compaction
 * 5. FileHandle lifecycle (leaks)
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import { BitcaskStore } from '../src/store.js';
import { StaleReadError } from '../src/segment.js';
import { encodeRecord } from '../src/record.js';

const TEST_DIR = './test-data-adversarial';

async function cleanTestDir() {
  try {
    await fs.rm(TEST_DIR, { recursive: true });
  } catch (error: any) {
    if (error.code !== 'ENOENT') {
      throw error;
    }
  }
}

/**
 * Get all segment files and their sizes.
 */
async function getSegmentSizes(dir: string): Promise<{ files: string[]; totalSize: number }> {
  const files = await fs.readdir(dir);
  const segments = files.filter(f => f.startsWith('segment_') && f.endsWith('.dat'));
  let totalSize = 0;
  for (const seg of segments) {
    const stats = await fs.stat(path.join(dir, seg));
    totalSize += stats.size;
  }
  return { files: segments, totalSize };
}

describe('ADVERSARIAL: Compaction Correctness', () => {
  beforeEach(async () => {
    await cleanTestDir();
  });

  afterEach(async () => {
    await cleanTestDir();
  });

  it('should NOT resurrect stale values after compaction', async () => {
    const store = await BitcaskStore.open(TEST_DIR, { maxSegmentSize: 512 });

    // Write key with value v1 (will be in old segment)
    await store.put('key', 'v1-stale');

    // Write lots of filler to force segment rollover
    for (let i = 0; i < 30; i++) {
      await store.put(`filler${i}`, 'x'.repeat(50));
    }

    // Now key is in OLD segment, and we have a NEW active segment
    // Overwrite key with v2 in NEW segment
    await store.put('key', 'v2-latest');

    // Verify v2 is visible before compaction
    expect(await store.get('key')).toBe('v2-latest');

    // Compact the old segments (should merge old segment with v1-stale)
    await store.compact();

    // CRITICAL: After compaction, get('key') MUST return v2-latest, NOT v1-stale
    const afterCompaction = await store.get('key');
    expect(afterCompaction).toBe('v2-latest');

    await store.close();
  });

  it('should NOT resurrect stale values after reopen when compaction merges an older segment (timestamp tie)', async () => {
    // Bug: compactSegments picked the latest value *within the compacted subset*,
    // ignoring the global index. If the live value lives in a NON-compacted newer
    // segment, the merged segment (which gets the HIGHEST id) carries the stale
    // value forward. On reopen, recovery scans by id order with last-write-wins on
    // equal timestamps, so the high-id merged file resurrects the stale value.
    //
    // Freeze the clock so every write shares one timestamp — the exact tie that
    // happens on a fast machine writing within a single millisecond.
    const realNow = Date.now.bind(Date);
    const fixed = realNow();
    Date.now = () => fixed;
    try {
      // Tiny segments so each put rolls over into its own segment (deterministic layout).
      const store = await BitcaskStore.open(TEST_DIR, { maxSegmentSize: 40 });
      await store.put('X', 'STALE_VALUE_0000'); // oldest segment holds X=stale
      await store.put('p', 'padpadpadpad');
      await store.put('X', 'FRESH_VALUE_0001'); // newer (non-compacted) segment holds X=fresh
      await store.put('q', 'padpadpadpad');
      await store.put('r', 'padpadpadpad');

      expect(await store.get('X')).toBe('FRESH_VALUE_0001');

      // compact() merges the 2 OLDEST closed segments — the ones carrying X=stale.
      await store.compact();
      expect(await store.get('X')).toBe('FRESH_VALUE_0001');
      await store.close();

      // Reopen: index rebuilt purely from segment files on disk.
      const store2 = await BitcaskStore.open(TEST_DIR);
      expect(await store2.get('X')).toBe('FRESH_VALUE_0001');
      await store2.close();
    } finally {
      Date.now = realNow;
    }
  });

  it('should preserve deletions across compaction', async () => {
    const store = await BitcaskStore.open(TEST_DIR, { maxSegmentSize: 512 });

    // Put key, force rollover, delete key, compact
    await store.put('deleteMe', 'value');

    // Force segment rollover
    for (let i = 0; i < 30; i++) {
      await store.put(`filler${i}`, 'x'.repeat(50));
    }

    await store.delete('deleteMe');
    await store.compact();

    // After compaction, key should still be deleted (tombstone honored)
    expect(await store.get('deleteMe')).toBeNull();

    // Reopen and check again
    await store.close();
    const store2 = await BitcaskStore.open(TEST_DIR);
    expect(await store2.get('deleteMe')).toBeNull();
    await store2.close();
  });

  it('should reduce disk space after compaction of overwrites', async () => {
    const store = await BitcaskStore.open(TEST_DIR, { maxSegmentSize: 512 });

    // Write the same keys multiple times to create lots of stale data
    for (let iter = 0; iter < 5; iter++) {
      for (let i = 0; i < 20; i++) {
        await store.put(`key${i}`, `value-iteration-${iter}`);
      }
    }

    const before = await getSegmentSizes(TEST_DIR);

    // Compact (should drop all stale values, keep only latest per key)
    await store.compact();

    const after = await getSegmentSizes(TEST_DIR);

    // Disk space should shrink (or at least not grow)
    expect(after.totalSize).toBeLessThan(before.totalSize);

    // Verify data integrity
    for (let i = 0; i < 20; i++) {
      expect(await store.get(`key${i}`)).toBe('value-iteration-4');
    }

    await store.close();
  });

  it('should handle compaction when all keys are deleted', async () => {
    const store = await BitcaskStore.open(TEST_DIR, { maxSegmentSize: 512 });

    // Write keys
    for (let i = 0; i < 30; i++) {
      await store.put(`key${i}`, `value${i}`);
    }

    // Delete all keys
    for (let i = 0; i < 30; i++) {
      await store.delete(`key${i}`);
    }

    // Compact (should result in a very small or empty merged segment)
    await store.compact();

    // All keys should still be null
    for (let i = 0; i < 30; i++) {
      expect(await store.get(`key${i}`)).toBeNull();
    }

    // keys() should return empty
    expect(store.keys()).toEqual([]);

    await store.close();
  });
});

describe('ADVERSARIAL: Crash Recovery', () => {
  beforeEach(async () => {
    await cleanTestDir();
  });

  afterEach(async () => {
    await cleanTestDir();
  });

  it('should recover valid records before truncated trailing record', async () => {
    let store = await BitcaskStore.open(TEST_DIR);
    await store.put('key1', 'value1');
    await store.put('key2', 'value2');
    await store.put('key3', 'value3');
    await store.close();

    // Simulate torn write: append partial garbage to active segment
    const activeSegment = path.join(TEST_DIR, 'segment_active.dat');
    const fd = await fs.open(activeSegment, 'a');
    // Append incomplete header (only 10 bytes instead of 18)
    await fd.write(Buffer.from('GARBAGE!!!'), 0, 10);
    await fd.close();

    // Reopen — should recover keys 1-3, ignore garbage
    store = await BitcaskStore.open(TEST_DIR);
    expect(await store.get('key1')).toBe('value1');
    expect(await store.get('key2')).toBe('value2');
    expect(await store.get('key3')).toBe('value3');

    // Store should still be writable
    await store.put('key4', 'value4');
    expect(await store.get('key4')).toBe('value4');

    await store.close();
  });

  it('should stop recovery at CRC error in middle of segment', async () => {
    let store = await BitcaskStore.open(TEST_DIR);
    await store.put('key1', 'value1');
    await store.put('key2', 'value2');
    await store.put('key3', 'value3');
    await store.close();

    // Corrupt the SECOND record (flip a byte in key2's data)
    const activeSegment = path.join(TEST_DIR, 'segment_active.dat');
    const data = await fs.readFile(activeSegment);

    // Find approximate offset of second record (after first record)
    // First record: 18 (header) + 4 (key1) + 6 (value1) = 28 bytes
    const corruptOffset = 28 + 18; // Start of second record's key
    data[corruptOffset] = data[corruptOffset] ^ 0xFF; // Flip bits

    await fs.writeFile(activeSegment, data);

    // Reopen — should recover ONLY key1 (stop at CRC error for key2)
    store = await BitcaskStore.open(TEST_DIR);

    // key1 should be recovered
    expect(await store.get('key1')).toBe('value1');

    // key2 and key3 should be lost (after corruption point)
    // This is expected Bitcask behavior: corruption loses tail of segment
    expect(await store.get('key2')).toBeNull();
    expect(await store.get('key3')).toBeNull();

    await store.close();
  });

  it('should handle empty segment file gracefully', async () => {
    // Create empty active segment
    await fs.mkdir(TEST_DIR, { recursive: true });
    await fs.writeFile(path.join(TEST_DIR, 'segment_active.dat'), Buffer.alloc(0));

    const store = await BitcaskStore.open(TEST_DIR);
    expect(await store.get('anykey')).toBeNull();
    expect(store.keys()).toEqual([]);

    // Should be writable
    await store.put('key', 'value');
    expect(await store.get('key')).toBe('value');

    await store.close();
  });
});

describe('ADVERSARIAL: Segment Rollover Atomicity', () => {
  beforeEach(async () => {
    await cleanTestDir();
  });

  afterEach(async () => {
    await cleanTestDir();
  });

  it('should retrieve keys written just before rollover', async () => {
    const store = await BitcaskStore.open(TEST_DIR, { maxSegmentSize: 512 });

    // Fill up to near-rollover
    for (let i = 0; i < 20; i++) {
      await store.put(`key${i}`, 'x'.repeat(20));
    }

    // Write one more key that should trigger rollover
    await store.put('edge-key', 'edge-value');

    // Write one more key AFTER rollover
    await store.put('post-rollover-key', 'post-value');

    // All keys should be retrievable
    expect(await store.get('edge-key')).toBe('edge-value');
    expect(await store.get('post-rollover-key')).toBe('post-value');

    for (let i = 0; i < 20; i++) {
      expect(await store.get(`key${i}`)).toBe('x'.repeat(20));
    }

    await store.close();
  });

  it('should update index correctly after rollover', async () => {
    const store = await BitcaskStore.open(TEST_DIR, { maxSegmentSize: 512 });

    // Write key in first segment
    await store.put('key-in-seg1', 'value1');

    // Force rollover
    for (let i = 0; i < 30; i++) {
      await store.put(`filler${i}`, 'x'.repeat(50));
    }

    // Write key in second segment (after rollover)
    await store.put('key-in-seg2', 'value2');

    // Both keys should be retrievable (index points to correct segments)
    expect(await store.get('key-in-seg1')).toBe('value1');
    expect(await store.get('key-in-seg2')).toBe('value2');

    // Reopen to verify index persistence
    await store.close();
    const store2 = await BitcaskStore.open(TEST_DIR);
    expect(await store2.get('key-in-seg1')).toBe('value1');
    expect(await store2.get('key-in-seg2')).toBe('value2');
    await store2.close();
  });
});

describe('ADVERSARIAL: Tombstone Handling', () => {
  beforeEach(async () => {
    await cleanTestDir();
  });

  afterEach(async () => {
    await cleanTestDir();
  });

  it('should handle delete-put-delete sequence correctly', async () => {
    const store = await BitcaskStore.open(TEST_DIR);

    await store.put('key', 'v1');
    await store.delete('key');
    expect(await store.get('key')).toBeNull();

    await store.put('key', 'v2');
    expect(await store.get('key')).toBe('v2');

    await store.delete('key');
    expect(await store.get('key')).toBeNull();

    await store.close();
  });

  it('should not include tombstones in keys() after compaction', async () => {
    const store = await BitcaskStore.open(TEST_DIR, { maxSegmentSize: 512 });

    // Write and delete keys
    for (let i = 0; i < 30; i++) {
      await store.put(`key${i}`, `value${i}`);
    }

    for (let i = 0; i < 15; i++) {
      await store.delete(`key${i}`);
    }

    // keys() before compaction should exclude deleted keys
    const keysBefore = store.keys().sort();
    expect(keysBefore).toHaveLength(15);

    // Compact (should drop tombstones entirely)
    await store.compact();

    // keys() after compaction should still exclude deleted keys
    const keysAfter = store.keys().sort();
    expect(keysAfter).toHaveLength(15);

    // Deleted keys should still be null
    for (let i = 0; i < 15; i++) {
      expect(await store.get(`key${i}`)).toBeNull();
    }

    await store.close();
  });

  it('should handle tombstone for never-written key', async () => {
    const store = await BitcaskStore.open(TEST_DIR);

    // Delete a key that was never written
    await store.delete('never-existed');
    expect(await store.get('never-existed')).toBeNull();
    expect(store.keys()).toEqual([]);

    // Should still be able to write it later
    await store.put('never-existed', 'now-exists');
    expect(await store.get('never-existed')).toBe('now-exists');

    await store.close();
  });
});

describe('ADVERSARIAL: Edge Cases', () => {
  beforeEach(async () => {
    await cleanTestDir();
  });

  afterEach(async () => {
    await cleanTestDir();
  });

  it('should handle empty string key', async () => {
    const store = await BitcaskStore.open(TEST_DIR);

    await store.put('', 'value-for-empty-key');
    expect(await store.get('')).toBe('value-for-empty-key');

    const keys = store.keys();
    expect(keys).toContain('');

    await store.close();
  });

  it('should handle very long key (near 64KB limit)', async () => {
    const store = await BitcaskStore.open(TEST_DIR);

    // 60KB key (within 65535 byte limit)
    const longKey = 'k'.repeat(60000);
    await store.put(longKey, 'value');
    expect(await store.get(longKey)).toBe('value');

    await store.close();
  });

  it('should reject key over 64KB limit', async () => {
    const store = await BitcaskStore.open(TEST_DIR);

    // 70KB key (exceeds 65535 byte limit)
    const tooLongKey = 'k'.repeat(70000);
    await expect(store.put(tooLongKey, 'value')).rejects.toThrow('Key too large');

    await store.close();
  });

  it('should handle value size boundaries', async () => {
    const store = await BitcaskStore.open(TEST_DIR);

    // 0-byte value
    await store.put('k1', '');
    expect(await store.get('k1')).toBe('');

    // 1-byte value
    await store.put('k2', 'x');
    expect(await store.get('k2')).toBe('x');

    // 1MB value
    const largeval = 'y'.repeat(1024 * 1024);
    await store.put('k3', largeval);
    expect(await store.get('k3')).toBe(largeval);

    await store.close();
  });

  it('should handle many small puts (stress test)', async () => {
    const store = await BitcaskStore.open(TEST_DIR);

    // Write 1000 small key-value pairs
    for (let i = 0; i < 1000; i++) {
      await store.put(`k${i}`, `v${i}`);
    }

    // Verify all are readable
    for (let i = 0; i < 1000; i++) {
      expect(await store.get(`k${i}`)).toBe(`v${i}`);
    }

    // keys() should return all 1000 keys
    expect(store.keys()).toHaveLength(1000);

    await store.close();
  });

  it('should handle rapid overwrites of same key', async () => {
    const store = await BitcaskStore.open(TEST_DIR);

    // Overwrite the same key 100 times
    for (let i = 0; i < 100; i++) {
      await store.put('hotkey', `version-${i}`);
    }

    // Should return latest value
    expect(await store.get('hotkey')).toBe('version-99');

    // After reopen, should still have latest value
    await store.close();
    const store2 = await BitcaskStore.open(TEST_DIR);
    expect(await store2.get('hotkey')).toBe('version-99');
    await store2.close();
  });
});

describe('ADVERSARIAL: Model-Based Property Test', () => {
  beforeEach(async () => {
    await cleanTestDir();
  });

  afterEach(async () => {
    await cleanTestDir();
  });

  it('should match reference map after random operations', async () => {
    const store = await BitcaskStore.open(TEST_DIR, { maxSegmentSize: 1024 });

    // Reference model: simple in-memory Map
    const referenceMap = new Map<string, string | null>();

    // Perform random operations: put, delete, overwrite
    const operations = [
      { op: 'put', key: 'a', value: 'v1' },
      { op: 'put', key: 'b', value: 'v2' },
      { op: 'put', key: 'c', value: 'v3' },
      { op: 'delete', key: 'b' },
      { op: 'put', key: 'a', value: 'v1-updated' },
      { op: 'put', key: 'd', value: 'v4' },
      { op: 'delete', key: 'd' },
      { op: 'put', key: 'e', value: 'v5' },
      { op: 'put', key: 'c', value: 'v3-updated' },
      { op: 'delete', key: 'e' },
      { op: 'put', key: 'f', value: 'v6' },
    ];

    for (const { op, key, value } of operations) {
      if (op === 'put') {
        await store.put(key, value!);
        referenceMap.set(key, value!);
      } else if (op === 'delete') {
        await store.delete(key);
        referenceMap.set(key, null);
      }
    }

    // Verify final state matches reference
    for (const [key, expectedValue] of referenceMap.entries()) {
      const actualValue = await store.get(key);
      expect(actualValue).toBe(expectedValue);
    }

    // Compact and recheck
    await store.compact();

    for (const [key, expectedValue] of referenceMap.entries()) {
      const actualValue = await store.get(key);
      expect(actualValue).toBe(expectedValue);
    }

    // Reopen and recheck
    await store.close();
    const store2 = await BitcaskStore.open(TEST_DIR);

    for (const [key, expectedValue] of referenceMap.entries()) {
      const actualValue = await store2.get(key);
      expect(actualValue).toBe(expectedValue);
    }

    // keys() should match non-deleted keys in reference
    const expectedKeys = Array.from(referenceMap.entries())
      .filter(([, v]) => v !== null)
      .map(([k]) => k)
      .sort();

    expect(store2.keys().sort()).toEqual(expectedKeys);

    await store2.close();
  });
});

describe('ADVERSARIAL: Concurrent Writes (Serialization)', () => {
  beforeEach(async () => {
    await cleanTestDir();
  });

  afterEach(async () => {
    await cleanTestDir();
  });

  it('should serialize concurrent puts without corrupting data', async () => {
    const store = await BitcaskStore.open(TEST_DIR);

    // Fire many puts in parallel (without awaiting sequentially)
    const promises = [];
    for (let i = 0; i < 50; i++) {
      promises.push(store.put(`concurrent-key-${i}`, `value-${i}`));
    }

    await Promise.all(promises);

    // Verify all writes succeeded and data is intact
    for (let i = 0; i < 50; i++) {
      expect(await store.get(`concurrent-key-${i}`)).toBe(`value-${i}`);
    }

    await store.close();
  });

  it('should handle interleaved put/delete/get operations', async () => {
    const store = await BitcaskStore.open(TEST_DIR);

    // Interleave operations
    const promises = [
      store.put('k1', 'v1'),
      store.put('k2', 'v2'),
      store.delete('k1'),
      store.put('k3', 'v3'),
      store.get('k2'),
      store.put('k1', 'v1-new'),
      store.delete('k3'),
    ];

    await Promise.all(promises);

    // Final state (order may vary due to concurrency, but final values should be consistent)
    // k1 should exist (either deleted or v1-new depending on race)
    // k2 should be v2
    // k3 should be deleted or exist (depending on race)

    // At minimum, no corruption should occur
    const k2 = await store.get('k2');
    expect(k2).toBe('v2'); // k2 should definitely be v2

    await store.close();
  });

  it('should not return bytes from a fresh active segment when rollover races a read', async () => {
    // Deterministic reproduction of the documented "multiple readers" invariant.
    // A lock-free read resolves the (active) segment object, then a rollover
    // renames segment_active.dat and a later write refills the same byte offset
    // in the fresh active file. A value-only read would then return unrelated
    // bytes. readValueChecked must instead detect the stale location, and the
    // full get() path must recover the correct value.
    const store = await BitcaskStore.open(TEST_DIR, { maxSegmentSize: 80 });
    await store.put('A', 'AAAA-value');

    // Capture the entry + segment the way get() does before its awaited read.
    const internals = store as unknown as {
      index: { get(k: string): { fileId: string; valuePos: number; valueSize: number; timestamp: number } | undefined };
      findSegment(fileId: string): { readValueChecked(k: string, p: number, s: number, t: number): Promise<Buffer> } | null;
    };
    const entry = internals.index.get('A')!;
    const staleSegment = internals.findSegment(entry.fileId)!;

    // A write that both rolls the active segment over (renaming the file 'A'
    // lives in) and reoccupies 'A''s old offset with new bytes.
    await store.put('filler', 'f'.repeat(64));

    // The read resolved earlier now completes against the stale segment object.
    await expect(
      staleSegment.readValueChecked('A', entry.valuePos, entry.valueSize, entry.timestamp)
    ).rejects.toBeInstanceOf(StaleReadError);

    // The public get() path recovers by re-consulting the index.
    expect(await store.get('A')).toBe('AAAA-value');
    await store.close();
  });

  it('should serve lock-free reads correctly while rollover races them', async () => {
    // The store documents "single writer, multiple readers": reads run
    // unserialized alongside writes. A rollover renames segment_active.dat and
    // rewrites index fileIds in place; a naive value-only read caught mid-await
    // would hit ENOENT / a short read / bytes from the fresh active segment.
    // Tiny segments make nearly every put roll over, widening the race window.
    const store = await BitcaskStore.open(TEST_DIR, { maxSegmentSize: 128 });

    await store.put('stable', 'stable-value-1234567890');

    const reads: Promise<void>[] = [];
    const writes: Promise<void>[] = [];
    for (let i = 0; i < 60; i++) {
      writes.push(store.put(`k${i}`, `value-number-${i}-padding-padding`));
      // Fire reads of the stable key against the churning segment set.
      reads.push(
        store.get('stable').then(v => {
          expect(v).toBe('stable-value-1234567890');
        })
      );
    }

    await Promise.all([...writes, ...reads]);
    await store.close();
  });

  it('should serve lock-free reads correctly while compaction deletes segments', async () => {
    // compact() unlinks the old segment files a concurrent get() may be reading.
    // The read must not throw ENOENT — it must observe either the pre- or
    // post-compaction location and return the correct value.
    const store = await BitcaskStore.open(TEST_DIR, { maxSegmentSize: 128 });

    // Build several closed segments carrying a live key.
    for (let i = 0; i < 30; i++) {
      await store.put(`k${i}`, `value-number-${i}-padding-padding`);
    }
    await store.put('survivor', 'survivor-value-abcdefghij');

    const reads: Promise<void>[] = [];
    for (let i = 0; i < 40; i++) {
      reads.push(
        store.get('survivor').then(v => {
          expect(v).toBe('survivor-value-abcdefghij');
        })
      );
    }

    await Promise.all([store.compact(), ...reads]);
    expect(await store.get('survivor')).toBe('survivor-value-abcdefghij');
    await store.close();
  });
});

describe('ADVERSARIAL: FileHandle Lifecycle', () => {
  beforeEach(async () => {
    await cleanTestDir();
  });

  afterEach(async () => {
    await cleanTestDir();
  });

  it('should not leak file handles after many open/close cycles', async () => {
    // Open and close many times
    for (let i = 0; i < 20; i++) {
      const store = await BitcaskStore.open(TEST_DIR);
      await store.put(`key${i}`, `value${i}`);
      await store.close();
    }

    // If there are leaks, this would eventually fail with EMFILE
    // Final open should succeed
    const store = await BitcaskStore.open(TEST_DIR);
    expect(await store.get('key19')).toBe('value19');
    await store.close();
  });

  it('should not allow operations after close', async () => {
    const store = await BitcaskStore.open(TEST_DIR);
    await store.put('key', 'value');
    await store.close();

    // Operations after close should throw
    await expect(store.put('key2', 'value2')).rejects.toThrow('Store is closed');
    await expect(store.get('key')).rejects.toThrow('Store is closed');
    await expect(store.delete('key')).rejects.toThrow('Store is closed');
  });

  it('should handle double close gracefully', async () => {
    const store = await BitcaskStore.open(TEST_DIR);
    await store.close();

    // Second close should not throw
    await expect(store.close()).resolves.not.toThrow();
  });
});

describe('ADVERSARIAL: Compaction with Active Segment', () => {
  beforeEach(async () => {
    await cleanTestDir();
  });

  afterEach(async () => {
    await cleanTestDir();
  });

  it('should not corrupt active segment during compaction', async () => {
    const store = await BitcaskStore.open(TEST_DIR, { maxSegmentSize: 512 });

    // Create multiple segments
    for (let i = 0; i < 50; i++) {
      await store.put(`old-key-${i}`, `old-value-${i}`);
    }

    // Write to active segment
    await store.put('active-key', 'active-value');

    // Compact old segments (should NOT touch active segment)
    await store.compact();

    // Active segment key should still be readable
    expect(await store.get('active-key')).toBe('active-value');

    // Old keys should still be intact
    expect(await store.get('old-key-0')).toBe('old-value-0');

    await store.close();
  });

  it('should handle compaction with only active segment (no-op)', async () => {
    const store = await BitcaskStore.open(TEST_DIR);

    // Write only to active segment (no closed segments)
    await store.put('key', 'value');

    // Compact should be a no-op (needs at least 2 closed segments)
    await store.compact();

    // Data should be intact
    expect(await store.get('key')).toBe('value');

    await store.close();
  });

  it('should not lose data when compaction races concurrent writes', async () => {
    // compact() must be serialized with put/delete under the write lock.
    // Both compaction and put-triggered rollover read-then-increment the same
    // nextSegmentId to mint a segment_<id>.dat filename; if they interleave
    // they allocate the same id and clobber each other's file. Small segments
    // make puts roll over frequently so the race window is wide.
    const store = await BitcaskStore.open(TEST_DIR, { maxSegmentSize: 256 });

    // Build up several closed segments with known keys.
    const expected = new Map<string, string>();
    for (let i = 0; i < 40; i++) {
      const key = `key${i}`;
      const value = `value-${i}`;
      await store.put(key, value);
      expected.set(key, value);
    }

    // Fire compaction concurrently with a burst of rollover-triggering puts.
    const puts: Promise<void>[] = [];
    for (let i = 40; i < 60; i++) {
      const key = `key${i}`;
      const value = `value-${i}`;
      puts.push(store.put(key, value).then(() => { expected.set(key, value); }));
    }
    await Promise.all([store.compact(), ...puts]);

    // Every key we successfully wrote must survive, both live...
    for (const [key, value] of expected) {
      expect(await store.get(key)).toBe(value);
    }

    // ...and after a reopen (index rebuilt from the segment files on disk).
    await store.close();
    const reopened = await BitcaskStore.open(TEST_DIR);
    for (const [key, value] of expected) {
      expect(await reopened.get(key)).toBe(value);
    }
    await reopened.close();
  });
});
