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

/**
 * The winning (latest) location for a key across the segments being compacted.
 * We record only the *location* during the scan phase — reading values is
 * deferred to Phase 2 because scanRecords invokes its callback synchronously
 * and does not await async work (see Segment.scanRecords).
 */
interface RecordLocation {
  segmentPath: string;
  valuePos: number;
  valueSize: number; // -1 for tombstones
  timestamp: number;
}

/**
 * Compact a list of segments by merging them and discarding stale data.
 * Returns the new merged segment file path.
 *
 * Algorithm:
 * 1. Scan all input segments and record, per key, the record whose location the
 *    global index currently points at — i.e. the *globally live* version. We
 *    must consult the index, NOT just the latest record within this subset: the
 *    live value for a key may live in a segment that is NOT being compacted
 *    (e.g. a newer active/closed segment). Carrying forward the subset-local
 *    latest would resurrect a stale value once the merged segment (which is
 *    assigned the highest segment id) is scanned last on reopen. The scan
 *    callback is synchronous (scanRecords does not await async callbacks), so we
 *    only remember where each live record lives here.
 * 2. For each surviving (non-tombstone) key, read its value and append it to a
 *    new merged segment. This also avoids reading stale/overwritten values.
 * 3. Close and fsync the new segment.
 * 4. Return the path for atomic swap by caller.
 *
 * The caller must hold the write lock so the index is stable for the duration
 * of the scan (see BitcaskStore.compact).
 */
export async function compactSegments(
  segmentPaths: string[],
  dataDir: string,
  nextSegmentId: number,
  index: MemIndex
): Promise<string> {
  if (segmentPaths.length === 0) {
    throw new Error('No segments to compact');
  }

  // Phase 1: Scan all segments and keep only records that the global index
  // currently points at (fileId + valuePos must match). A record in the
  // compacted subset that the index no longer references has been superseded —
  // whether by a later write within this subset OR by a write in a segment we
  // are not compacting — and must be dropped as stale.
  const survivors = new Map<string, RecordLocation>();

  for (const segmentPath of segmentPaths) {
    const fileId = path.basename(segmentPath);
    const segment = new Segment(segmentPath);
    await segment.scanRecords((key, timestamp, valuePos, valueSize) => {
      const live = index.get(key);
      if (live && live.fileId === fileId && live.valuePos === valuePos) {
        survivors.set(key, { segmentPath, valuePos, valueSize, timestamp });
      }
    });
  }

  // Phase 2: Read each surviving value and write it to the new merged segment.
  const mergedPath = path.join(dataDir, `segment_${String(nextSegmentId).padStart(6, '0')}.dat`);
  const mergedSegment = new Segment(mergedPath);
  await mergedSegment.open();

  // Cache one Segment per source path so we don't reconstruct it per key.
  const readSegments = new Map<string, Segment>();
  const segmentFor = (p: string): Segment => {
    let s = readSegments.get(p);
    if (!s) {
      s = new Segment(p);
      readSegments.set(p, s);
    }
    return s;
  };

  for (const [key, loc] of survivors) {
    // Drop tombstones (deleted keys) — nothing to carry forward.
    if (loc.valueSize === TOMBSTONE_VALUE_SIZE) {
      continue;
    }

    const valueBuffer = await segmentFor(loc.segmentPath).readValue(loc.valuePos, loc.valueSize);
    const recordBuffer = encodeRecord(key, valueBuffer.toString('utf-8'), loc.timestamp);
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
