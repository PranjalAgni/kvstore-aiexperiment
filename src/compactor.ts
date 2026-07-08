/**
 * Compaction and merging for Bitcask log-structured storage.
 *
 * Compaction reclaims disk space by:
 * 1. Scanning old segments and keeping only the latest value for each key
 * 2. Discarding stale values (overwritten keys)
 * 3. Removing tombstones for deleted keys (if they're the final state)
 * 4. Writing surviving records into a new merged segment
 * 5. Atomically swapping the old segments for the new one
 *
 * DDIA §3.1: Background compaction/merging is essential for log-structured storage.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { Segment } from './segment.js';
import { MemIndex, IndexEntry } from './mem-index.js';
import { encodeRecord, TOMBSTONE_VALUE_SIZE } from './record.js';

export interface CompactionOptions {
  dataDir: string;
  segments: Segment[];
  index: MemIndex;
}

interface RecordData {
  key: string;
  value: string | null; // null for tombstones
  timestamp: number;
  valueSize: number;
}

/**
 * Compact a list of segments by merging them and discarding stale data.
 * Returns the new merged segment file path.
 *
 * Algorithm:
 * 1. Scan all input segments and collect records into a map (latest per key)
 * 2. Write surviving records to a new temporary segment
 * 3. Close and fsync the new segment
 * 4. Return the path for atomic swap by caller
 */
export async function compactSegments(
  segmentPaths: string[],
  dataDir: string,
  nextSegmentId: number
): Promise<string> {
  if (segmentPaths.length === 0) {
    throw new Error('No segments to compact');
  }

  // Phase 1: Scan all segments and build a map of latest values per key
  const recordMap = new Map<string, RecordData>();

  for (const segmentPath of segmentPaths) {
    const segment = new Segment(segmentPath);
    await segment.scanRecords(async (key, timestamp, valuePos, valueSize) => {
      // Determine if this is a tombstone
      const isTombstone = valueSize === TOMBSTONE_VALUE_SIZE;

      // Read the value if not a tombstone
      let value: string | null = null;
      if (!isTombstone && valueSize > 0) {
        const segment = new Segment(segmentPath);
        const valueBuffer = await segment.readValue(valuePos, valueSize);
        value = valueBuffer.toString('utf-8');
      }

      // Check if we should keep this record (latest timestamp wins)
      const existing = recordMap.get(key);
      if (!existing || timestamp > existing.timestamp) {
        recordMap.set(key, {
          key,
          value,
          timestamp,
          valueSize
        });
      }
    });
  }

  // Phase 2: Write surviving records to a new merged segment
  const mergedPath = path.join(dataDir, `segment_${String(nextSegmentId).padStart(6, '0')}.dat`);
  const mergedSegment = new Segment(mergedPath);
  await mergedSegment.open();

  for (const record of recordMap.values()) {
    // Skip tombstones that are the final state (compaction removes them)
    // Keep tombstones only if they're needed (but in our simple model, we drop them all)
    if (record.valueSize === TOMBSTONE_VALUE_SIZE) {
      continue; // Drop deleted keys
    }

    // Encode and write the record
    const recordBuffer = encodeRecord(record.key, record.value || '', record.timestamp);
    await mergedSegment.append(recordBuffer);
  }

  await mergedSegment.close();

  return mergedPath;
}

/**
 * Update the in-memory index after compaction.
 * Removes entries for the old segments and adds entries for the new merged segment.
 * IMPORTANT: Only update index entries that actually point to the old segments being compacted.
 * Do not touch entries that point to other segments (like the active segment).
 */
export async function updateIndexAfterCompaction(
  newSegmentPath: string,
  oldSegmentPaths: string[],
  index: MemIndex
): Promise<void> {
  const newFileId = path.basename(newSegmentPath);
  const oldFileIds = oldSegmentPaths.map(p => path.basename(p));

  // Build a map of compacted keys from the new segment
  const compactedKeys = new Map<string, IndexEntry>();
  const newSegment = new Segment(newSegmentPath);
  await newSegment.scanRecords((key, timestamp, valuePos, valueSize) => {
    if (valueSize !== TOMBSTONE_VALUE_SIZE) {
      compactedKeys.set(key, {
        fileId: newFileId,
        valuePos,
        valueSize,
        timestamp
      });
    }
  });

  // Update index: only replace entries that point to old segments
  // If a key has a newer value in a different segment, keep that entry
  for (const [key, entry] of index.entries()) {
    if (oldFileIds.includes(entry.fileId)) {
      // This entry points to an old segment being compacted
      const compactedEntry = compactedKeys.get(key);
      if (compactedEntry) {
        // Replace with the compacted version (only if it's not older than what we have)
        if (compactedEntry.timestamp >= entry.timestamp) {
          index.set(key, compactedEntry);
        }
      } else {
        // Key was deleted or doesn't exist in compacted segment — remove it
        index.delete(key);
      }
    }
    // Otherwise, leave the entry alone (it points to a different segment)
  }
}

/**
 * Delete old segment files after successful compaction.
 */
export async function deleteOldSegments(segmentPaths: string[]): Promise<void> {
  for (const segmentPath of segmentPaths) {
    try {
      await fs.unlink(segmentPath);
    } catch (error: any) {
      // Log but don't fail — compaction succeeded, this is just cleanup
      console.warn(`Failed to delete old segment ${segmentPath}:`, error.message);
    }
  }
}
